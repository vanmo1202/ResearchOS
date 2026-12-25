const { retryPolicy } = require("./research-retry.service");
const db = require("../config/database");
const model = require("../models/run.model");
const requests = require("../models/request.model");
const { randomUUID } = require("node:crypto");
const { STAGES, invalid, options, key } = require("../validators/run.validator");
const terminal = ["completed", "partial", "failed", "cancelled"];
const error = (message, status = 404) => Object.assign(new Error(message), { status });
async function requireRun(id) {
  const run = await model.find(id);
  if (!run) throw error("Run not found");
  return run;
}
async function create(requestId, body, idempotencyKey) {
  return db.transaction((tx) => createInTransaction(tx, requestId, body, idempotencyKey));
}
// Dùng chung cho API và lịch tự động: tạo snapshot đầu vào và job planning trong cùng transaction.
async function createInTransaction(tx, requestId, body, idempotencyKey) {
  const opts = options(body);
  key(idempotencyKey);
  const request = await requests.findById(requestId);
  if (!request) throw error("Research request not found");
  const previous = await tx.get(
    "SELECT * FROM research_runs WHERE request_id=$1 AND idempotency_key=$2",
    [requestId, idempotencyKey],
  );
  if (previous) {
    const snapshot = JSON.parse(previous.input_snapshot_json);
    if (Object.entries(opts).some(([k, v]) => snapshot[k] !== v))
      throw error("Idempotency key reused with different input", 409);
    return previous;
  }
  const id = randomUUID(),
    date = model.now();
  await tx.run(
    `INSERT INTO research_runs(id,request_id,input_snapshot_json,status,current_stage,created_at,updated_at,idempotency_key,orchestration) VALUES($1,$2,$3,'queued','planning',$4,$5,$6,$7)`,
    [
      id,
      requestId,
      JSON.stringify({ ...request, ...opts }),
      date,
      date,
      idempotencyKey,
      opts.orchestration,
    ],
  );
  await model.event(tx, id, "planning", "run.created", "Research run queued");
  await model.enqueue(tx, id, "planning", { round: 0 }, "planning:0");
  return tx.get("SELECT * FROM research_runs WHERE id=$1", [id]);
}
async function progress(requestId, id) {
  // Run/stage/job fields must come from the same worker-visible PostgreSQL snapshot.
  return db.transaction(
    async () => {
      const run = await requireRun(id);
      if (run.request_id !== requestId) throw error("Run not found for request");
      const jobs = await model.jobs(id);
      const succeededJobs = jobs.filter((job) => job.status === "succeeded");
      const completedStages = [...new Set(succeededJobs.map((job) => job.stage))];
      const analysis = await model.latestAnalysis(id);
      const evidence = analysis ? JSON.parse(analysis.evidence_json) : [];
      const sources = await db.get("SELECT COUNT(*) count FROM source_versions WHERE run_id=$1", [
        id,
      ]);
      return {
        requestId,
        runId: id,
        status: run.status,
        orchestration: run.orchestration,
        currentStage: run.current_stage,
        currentRound: run.current_round,
        completedStages,
        progressMeaning: "stage_execution_not_citation_verification",
        stageQuality: Object.fromEntries(
          succeededJobs.map((job) => [
            job.stage,
            JSON.parse(job.output_json || "{}").qualityStatus || "unverified",
          ]),
        ),
        currentJob: publicJob(
          jobs.find((j) => ["running", "queued", "retry_waiting"].includes(j.status)),
        ),
        retry: retryPolicy(run, {
          sourceCount: sources.count,
          coverage: analysis?.coverage_status,
        }),
        percent:
          run.status === "completed" || (run.status === "partial" && completedStages.length === 6)
            ? 100
            : Math.min(99, Math.round((completedStages.length / 6) * 100)),
        sourceCount: sources.count,
        evidenceCount: evidence.length,
        answeredQuestions: new Set(evidence.map((e) => e.questionId)).size,
        recentEvents: await db.all(
          "SELECT * FROM run_events WHERE run_id=$1 ORDER BY id DESC LIMIT 30",
          [id],
        ),
        lastError: run.error_code ? { code: run.error_code, message: run.error_message } : null,
      };
    },
    { readOnly: true },
  );
}
function publicJob(job) {
  if (!job) return null;
  const { locked_by, input_json, ...safe } = job;
  return {
    ...safe,
    output: job.output_json ? JSON.parse(job.output_json) : null,
    error: job.error_json ? JSON.parse(job.error_json) : null,
  };
}
async function cancel(id) {
  await requireRun(id);
  return db.transaction(async (tx) => {
    const run = await tx.get("SELECT * FROM research_runs WHERE id=$1", [id]);
    if (terminal.includes(run.status)) return run;
    await tx.run(
      "UPDATE research_runs SET status='cancelled',completed_at=$1,updated_at=$2 WHERE id=$3",
      [model.now(), model.now(), id],
    );
    await tx.run(
      "UPDATE stage_jobs SET status='cancelled',locked_by=NULL,locked_until=NULL,completed_at=$1 WHERE run_id=$2 AND status IN ('queued','running','retry_waiting')",
      [model.now(), id],
    );
    await model.event(tx, id, run.current_stage, "run.cancelled", "Research run cancelled");
    return tx.get("SELECT * FROM research_runs WHERE id=$1", [id]);
  });
}
// Chọn stage được phép chạy lại từ trạng thái và ngân sách hiện tại; dùng lại job nếu trùng key.
async function retry(id, stage, idempotencyKey) {
  key(idempotencyKey);
  await requireRun(id);
  return db.transaction(async (tx) => {
    const previous = await tx.get(
      "SELECT * FROM stage_jobs WHERE run_id=$1 AND idempotency_key=$2",
      [id, idempotencyKey],
    );
    if (previous) {
      if (stage && previous.stage !== stage)
        throw error("Idempotency key reused for another stage", 409);
      return previous;
    }
    const run = await tx.get("SELECT * FROM research_runs WHERE id=$1", [id]);
    if (!["failed", "partial"].includes(run.status))
      throw error("Only failed or partial runs can be retried", 409);
    const last = await tx.get(
      "SELECT * FROM stage_jobs WHERE run_id=$1 ORDER BY legacy_position DESC LIMIT 1",
      [id],
    );
    const sourceCount = await tx.get("SELECT COUNT(*) count FROM source_versions WHERE run_id=$1", [
      id,
    ]);
    const analysis = await model.latestAnalysis(id);
    const policy = retryPolicy(run, {
      sourceCount: sourceCount.count,
      coverage: analysis?.coverage_status,
    });
    if (!policy.allowed) throw error(policy.reason, 409);
    stage = stage || policy.stage || last.stage;
    if (!STAGES.includes(stage)) throw invalid("Invalid stage");
    const previousStage = STAGES[STAGES.indexOf(stage) - 1];
    if (
      previousStage &&
      !(await tx.get(
        "SELECT id FROM stage_jobs WHERE run_id=$1 AND stage=$2 AND status='succeeded'",
        [id, previousStage],
      ))
    )
      throw error("Previous stage must succeed first", 409);
    const job = await model.enqueue(
      tx,
      id,
      stage,
      { round: run.current_round, retry: true },
      idempotencyKey,
    );
    await tx.run(
      "UPDATE research_runs SET status='queued',current_stage=$1,completed_at=NULL,error_code=NULL,error_message=NULL,updated_at=$2 WHERE id=$3",
      [stage, model.now(), id],
    );
    await model.event(tx, id, stage, "run.retry_requested", policy.reason, {
      previousError: run.error_code,
      stage,
      searchCalls: run.search_calls,
      llmCalls: run.llm_calls,
    });
    return job;
  });
}
async function dispatch(id, stage, idempotencyKey) {
  key(idempotencyKey);
  if (!STAGES.includes(stage)) throw invalid("Invalid stage");
  const run = await requireRun(id);
  const previous = await db.get("SELECT * FROM stage_jobs WHERE run_id=$1 AND idempotency_key=$2", [
    id,
    idempotencyKey,
  ]);
  if (previous) {
    if (previous.stage !== stage) throw error("Idempotency key reused for another stage", 409);
    await db.run(
      "UPDATE dispatch_outbox SET status='released' WHERE job_id=$1 AND status='pending'",
      [previous.id],
    );
    return previous;
  }
  // n8n chỉ được phát hành stage đã được backend lên lịch với đúng idempotency key.
  const current = await db.get(
    "SELECT * FROM stage_jobs WHERE run_id=$1 AND stage=$2 ORDER BY legacy_position DESC LIMIT 1",
    [id, stage],
  );
  if (!current || stage !== run.current_stage)
    throw error("Stage is not scheduled for this run", 409);
  if (current.idempotency_key !== idempotencyKey)
    throw error("Use the canonical stage idempotency key", 409);
  return current;
}
module.exports = {
  create,
  createInTransaction,
  progress,
  cancel,
  retry,
  dispatch,
  requireRun,
  publicJob,
  terminal,
};
