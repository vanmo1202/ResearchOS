/**
 * Dịch vụ điều phối vòng đời lượt chạy nghiên cứu 6 giai đoạn (Research Runs / WF01):
 * - Tạo lượt chạy mới kèm khóa chống gửi trùng (`idempotency_key`) và xếp hàng giai đoạn `planning`.
 * - Tổng hợp ảnh chụp tiến độ (`progress`) từ cùng một snapshot chỉ đọc của PostgreSQL.
 * - Hủy lượt chạy (`cancel`), thử lại giai đoạn lỗi (`retry`) theo chính sách ngân sách và nguồn,
 *   và phát hành job theo yêu cầu từ n8n WF01 (`dispatch`).
 */

const { randomUUID } = require("node:crypto");
const db = require("../config/database");
const runModel = require("../models/run.model");
const requestModel = require("../models/request.model");
const { retryPolicy, needsSourceCheck } = require("./research-retry.service");
const { isEligibleSource } = require("./source-quality.service");
const { STAGES, invalid, options, key } = require("../validators/run.validator");

const TERMINAL_RUN_STATUSES = ["completed", "partial", "failed", "cancelled"];
const ACTIVE_JOB_STATUSES = ["running", "queued", "retry_waiting"];
const TOTAL_PIPELINE_STAGES = 6;
const RECENT_EVENTS_LIMIT = 30;

/**
 * Tạo đối tượng lỗi HTTP có gắn status code.
 */
function createHttpError(message, status = 404) {
  return Object.assign(new Error(message), { status });
}

/**
 * Tìm lượt chạy theo ID; ném lỗi HTTP 404 nếu không tồn tại.
 */
async function requireRun(runId) {
  const run = await runModel.find(runId);
  if (!run) {
    throw createHttpError("Run not found");
  }
  return run;
}

/**
 * Tạo một lượt chạy nghiên cứu mới bên trong transaction PostgreSQL.
 */
async function create(requestId, body, idempotencyKey) {
  return db.transaction((tx) => createInTransaction(tx, requestId, body, idempotencyKey));
}

/**
 * Hàm lõi tạo lượt chạy trong transaction (dùng chung cho API công khai và lịch chạy tự động WF05):
 * - Nếu trùng `idempotency_key` với cùng cấu hình thì trả lại lượt chạy đã tạo (idempotent).
 * - Nếu trùng `idempotency_key` nhưng khác cấu hình thì trả HTTP 409.
 * - Lưu snapshot đầu vào, ghi sự kiện `run.created` và xếp job `planning:0`.
 */
async function createInTransaction(tx, requestId, body, idempotencyKey) {
  const runOptions = options(body);
  key(idempotencyKey);

  const request = await requestModel.findById(requestId);
  if (!request) {
    throw createHttpError("Research request not found");
  }

  const existingRun = await tx.get(
    "SELECT * FROM research_runs WHERE request_id = $1 AND idempotency_key = $2",
    [requestId, idempotencyKey],
  );
  if (existingRun) {
    const savedSnapshot = JSON.parse(existingRun.input_snapshot_json);
    const hasDifferentInput = Object.entries(runOptions).some(
      ([optionKey, optionValue]) => savedSnapshot[optionKey] !== optionValue,
    );
    if (hasDifferentInput) {
      throw createHttpError("Idempotency key reused with different input", 409);
    }
    return existingRun;
  }

  const runId = randomUUID();
  const timestamp = runModel.now();

  await tx.run(
    `INSERT INTO research_runs
       (id, request_id, input_snapshot_json, status, current_stage, created_at, updated_at, idempotency_key, orchestration)
     VALUES ($1, $2, $3, 'queued', 'planning', $4, $5, $6, $7)`,
    [
      runId,
      requestId,
      JSON.stringify({ ...request, ...runOptions }),
      timestamp,
      timestamp,
      idempotencyKey,
      runOptions.orchestration,
    ],
  );

  await runModel.event(tx, runId, "planning", "run.created", "Research run queued");
  await runModel.enqueue(tx, runId, "planning", { round: 0 }, "planning:0");
  return tx.get("SELECT * FROM research_runs WHERE id = $1", [runId]);
}

/**
 * Chuẩn bị ngữ cảnh nguồn phục vụ chính sách retry:
 * chỉ đọc nội dung nguồn khi run đã dừng do lỗi bằng chứng để tránh tải dữ liệu lớn lúc poll tiến độ.
 */
async function buildRetryContext(run, sourceCount, coverage) {
  if (!needsSourceCheck(run)) {
    return { sourceCount, coverage };
  }

  const input = JSON.parse(run.input_snapshot_json);
  const sourcesWithChunks = await db.all(
    `SELECT s.url, s.provider, s.original_content
     FROM source_versions s
     WHERE s.run_id = $1
       AND EXISTS (
         SELECT 1
         FROM source_chunks_v2 c
         WHERE c.run_id = s.run_id AND c.source_version_id = s.id
       )`,
    [run.id],
  );

  return {
    sourceCount,
    coverage,
    hasUsableSources: sourcesWithChunks.some((source) => isEligibleSource(input, source)),
  };
}

/**
 * Tính phần trăm hoàn thành theo số giai đoạn đã chạy xong (chỉ phản ánh tiến độ thực thi stage).
 */
function calculateProgressPercent(runStatus, completedStageCount) {
  const isFinishedAllStages =
    runStatus === "completed" ||
    (runStatus === "partial" && completedStageCount === TOTAL_PIPELINE_STAGES);

  if (isFinishedAllStages) {
    return 100;
  }
  return Math.min(99, Math.round((completedStageCount / TOTAL_PIPELINE_STAGES) * 100));
}

/**
 * Lấy ảnh chụp tiến độ nhất quán (trong transaction chỉ đọc) của một lượt chạy nghiên cứu.
 */
async function progress(requestId, runId) {
  return db.transaction(
    async () => {
      const run = await requireRun(runId);
      if (run.request_id !== requestId) {
        throw createHttpError("Run not found for request");
      }

      const jobs = await runModel.jobs(runId);
      const succeededJobs = jobs.filter((job) => job.status === "succeeded");
      const completedStages = [...new Set(succeededJobs.map((job) => job.stage))];
      const analysis = await runModel.latestAnalysis(runId);
      const evidenceList = analysis ? JSON.parse(analysis.evidence_json) : [];
      const sourceSummary = await db.get(
        "SELECT COUNT(*) AS count FROM source_versions WHERE run_id = $1",
        [runId],
      );

      const stageQuality = Object.fromEntries(
        succeededJobs.map((job) => [
          job.stage,
          JSON.parse(job.output_json || "{}").qualityStatus || "unverified",
        ]),
      );
      const activeJob = jobs.find((job) => ACTIVE_JOB_STATUSES.includes(job.status));
      const retryDetails = await buildRetryContext(
        run,
        sourceSummary.count,
        analysis?.coverage_status,
      );
      const recentEvents = await db.all(
        `SELECT *
         FROM run_events
         WHERE run_id = $1
         ORDER BY id DESC
         LIMIT ${RECENT_EVENTS_LIMIT}`,
        [runId],
      );

      return {
        requestId,
        runId,
        status: run.status,
        orchestration: run.orchestration,
        currentStage: run.current_stage,
        currentRound: run.current_round,
        completedStages,
        progressMeaning: "stage_execution_not_citation_verification",
        stageQuality,
        currentJob: publicJob(activeJob),
        retry: retryPolicy(run, retryDetails),
        percent: calculateProgressPercent(run.status, completedStages.length),
        sourceCount: sourceSummary.count,
        evidenceCount: evidenceList.length,
        answeredQuestions: new Set(evidenceList.map((item) => item.questionId)).size,
        recentEvents,
        lastError: run.error_code ? { code: run.error_code, message: run.error_message } : null,
      };
    },
    { readOnly: true },
  );
}

/**
 * Chuẩn hóa bản ghi `stage_jobs` trước khi trả ra API (ẩn `locked_by`, `input_json` và parse JSON).
 */
function publicJob(job) {
  if (!job) {
    return null;
  }
  const { locked_by: _lockedBy, input_json: _inputJson, ...safeFields } = job;
  return {
    ...safeFields,
    output: job.output_json ? JSON.parse(job.output_json) : null,
    error: job.error_json ? JSON.parse(job.error_json) : null,
  };
}

/**
 * Hủy một lượt chạy chưa kết thúc và hủy toàn bộ các job đang chờ/đang chạy của lượt đó.
 */
async function cancel(runId) {
  await requireRun(runId);
  return db.transaction(async (tx) => {
    const run = await tx.get("SELECT * FROM research_runs WHERE id = $1", [runId]);
    if (TERMINAL_RUN_STATUSES.includes(run.status)) {
      return run;
    }

    const timestamp = runModel.now();
    await tx.run(
      "UPDATE research_runs SET status = 'cancelled', completed_at = $1, updated_at = $2 WHERE id = $3",
      [timestamp, timestamp, runId],
    );
    await tx.run(
      `UPDATE stage_jobs
       SET status = 'cancelled', locked_by = NULL, locked_until = NULL, completed_at = $1
       WHERE run_id = $2 AND status IN ('queued', 'running', 'retry_waiting')`,
      [timestamp, runId],
    );
    await runModel.event(tx, runId, run.current_stage, "run.cancelled", "Research run cancelled");
    return tx.get("SELECT * FROM research_runs WHERE id = $1", [runId]);
  });
}

/**
 * Yêu cầu chạy lại một lượt nghiên cứu đang ở trạng thái `failed` hoặc `partial`:
 * - Kiểm tra idempotency key để chống tạo job trùng.
 * - Kiểm tra chính sách retry (`retryPolicy`), nguồn khả dụng và điều kiện giai đoạn trước đã thành công.
 * - Giữ nguyên nguồn, bằng chứng và bộ đếm ngân sách đã tiêu thụ; đưa job mới vào hàng đợi.
 */
async function retry(runId, requestedStage, idempotencyKey) {
  key(idempotencyKey);
  await requireRun(runId);

  return db.transaction(async (tx) => {
    // Bước 1: Kiểm tra idempotency key trước để trả lại job cũ nếu client gửi lại cùng key
    const existingJob = await tx.get(
      "SELECT * FROM stage_jobs WHERE run_id = $1 AND idempotency_key = $2",
      [runId, idempotencyKey],
    );
    if (existingJob) {
      if (requestedStage && existingJob.stage !== requestedStage) {
        throw createHttpError("Idempotency key reused for another stage", 409);
      }
      return existingJob;
    }

    // Bước 2: Kiểm tra trạng thái lượt chạy và tính toán chính sách retry hợp lệ
    const run = await tx.get("SELECT * FROM research_runs WHERE id = $1", [runId]);
    if (run.status !== "failed" && run.status !== "partial") {
      throw createHttpError("Only failed or partial runs can be retried", 409);
    }

    const lastJob = await tx.get(
      "SELECT * FROM stage_jobs WHERE run_id = $1 ORDER BY legacy_position DESC LIMIT 1",
      [runId],
    );
    const sourceSummary = await tx.get(
      "SELECT COUNT(*) AS count FROM source_versions WHERE run_id = $1",
      [runId],
    );
    const analysis = await runModel.latestAnalysis(runId);
    const context = await buildRetryContext(run, sourceSummary.count, analysis?.coverage_status);
    const policy = retryPolicy(run, context);

    if (!policy.allowed) {
      throw createHttpError(policy.reason, 409);
    }

    const targetStage = requestedStage || policy.stage || lastJob.stage;
    if (targetStage === "analyzing" && context.hasUsableSources === false) {
      throw createHttpError(
        "Không có nội dung nguồn đủ điều kiện. Hãy thử lại từ bước thu thập nguồn.",
        409,
      );
    }
    if (!STAGES.includes(targetStage)) {
      throw invalid("Invalid stage");
    }

    // Bước 3: Đảm bảo giai đoạn liền trước đã từng chạy thành công
    const previousStage = STAGES[STAGES.indexOf(targetStage) - 1];
    if (previousStage) {
      const previousSucceeded = await tx.get(
        "SELECT id FROM stage_jobs WHERE run_id = $1 AND stage = $2 AND status = 'succeeded'",
        [runId, previousStage],
      );
      if (!previousSucceeded) {
        throw createHttpError("Previous stage must succeed first", 409);
      }
    }

    // Bước 4: Xếp job chạy lại và đặt lại trạng thái lượt chạy về queued
    const queuedJob = await runModel.enqueue(
      tx,
      runId,
      targetStage,
      { round: run.current_round, retry: true },
      idempotencyKey,
    );

    await tx.run(
      `UPDATE research_runs
       SET status = 'queued', current_stage = $1, completed_at = NULL,
           error_code = NULL, error_message = NULL, updated_at = $2
       WHERE id = $3`,
      [targetStage, runModel.now(), runId],
    );

    await runModel.event(tx, runId, targetStage, "run.retry_requested", policy.reason, {
      previousError: run.error_code,
      stage: targetStage,
      searchCalls: run.search_calls,
      llmCalls: run.llm_calls,
    });

    return queuedJob;
  });
}

/**
 * Phát hành (release) một stage đã được backend lên lịch khi n8n WF01 gọi vào endpoint nội bộ.
 * n8n chỉ được phép giải phóng đúng stage hiện tại kèm đúng `idempotency_key` chuẩn của backend.
 */
async function dispatch(runId, stage, idempotencyKey) {
  key(idempotencyKey);
  if (!STAGES.includes(stage)) {
    throw invalid("Invalid stage");
  }

  const run = await requireRun(runId);
  const existingJob = await db.get(
    "SELECT * FROM stage_jobs WHERE run_id = $1 AND idempotency_key = $2",
    [runId, idempotencyKey],
  );

  if (existingJob) {
    if (existingJob.stage !== stage) {
      throw createHttpError("Idempotency key reused for another stage", 409);
    }
    await db.run(
      "UPDATE dispatch_outbox SET status = 'released' WHERE job_id = $1 AND status = 'pending'",
      [existingJob.id],
    );
    return existingJob;
  }

  const currentStageJob = await db.get(
    "SELECT * FROM stage_jobs WHERE run_id = $1 AND stage = $2 ORDER BY legacy_position DESC LIMIT 1",
    [runId, stage],
  );
  if (!currentStageJob || stage !== run.current_stage) {
    throw createHttpError("Stage is not scheduled for this run", 409);
  }
  if (currentStageJob.idempotency_key !== idempotencyKey) {
    throw createHttpError("Use the canonical stage idempotency key", 409);
  }
  return currentStageJob;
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
  terminal: TERMINAL_RUN_STATUSES,
};
