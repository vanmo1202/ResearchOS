const { randomUUID } = require("node:crypto");

const db = require("../config/database");
const runModel = require("../models/run.model");
const { STAGES } = require("../validators/run.validator");
const defaultResearchProvider = require("../providers/research.provider");

const LEASE_DURATION_MS = 30000;
const HEARTBEAT_INTERVAL_MS = 5000;
const MAX_STAGE_DURATION_MS = 8 * 60 * 1000;
const SOURCE_CHUNK_STEP = 900;
const SOURCE_CHUNK_WINDOW = 1000;
const MAX_QUOTE_LENGTH = 400;
const NON_RETRYABLE_ERROR_PREFIX =
  /^(PROVIDER_AUTH|PROVIDER_CONFIGURATION|BUDGET_|MOCK_|INVALID_)/;
const SAFE_ERROR_CODE_PATTERN = /^[A-Z_0-9]{1,64}$/;

/**
 * Thu hồi các stage job bị hết hạn lease (ví dụ worker bị sập giữa chừng).
 * Nếu job đã hết số lần thử cho phép thì đánh dấu thất bại cả job lẫn research run.
 *
 * @param {object} tx Kết nối transaction PostgreSQL hiện tại.
 */
async function recoverExpiredJobs(tx) {
  const expiredJobs = await tx.all(
    `SELECT j.*
     FROM stage_jobs j
     JOIN research_runs r ON r.id = j.run_id
     WHERE j.status = 'running'
       AND j.locked_until <= $1
       AND r.status = 'running'`,
    [runModel.now()],
  );

  for (const expiredJob of expiredJobs) {
    const isAttemptsExhausted = expiredJob.attempts >= expiredJob.max_attempts;
    const nextJobStatus = isAttemptsExhausted ? "failed" : "queued";
    const eventType = isAttemptsExhausted ? "job.failed" : "job.recovered";

    await tx.run(
      `UPDATE stage_jobs
       SET status = $1,
           locked_by = NULL,
           locked_until = NULL,
           error_json = $2
       WHERE id = $3`,
      [
        nextJobStatus,
        JSON.stringify({
          code: "LEASE_EXPIRED",
          message: "Worker lease expired",
        }),
        expiredJob.id,
      ],
    );

    await runModel.event(
      tx,
      expiredJob.run_id,
      expiredJob.stage,
      eventType,
      "Worker lease expired",
      { jobId: expiredJob.id },
    );

    if (isAttemptsExhausted) {
      const nowIso = runModel.now();
      await tx.run(
        `UPDATE research_runs
         SET status = 'failed',
             error_code = 'LEASE_EXPIRED',
             error_message = 'Worker recovery attempts exhausted',
             completed_at = $1,
             updated_at = $2
         WHERE id = $3`,
        [nowIso, nowIso, expiredJob.run_id],
      );
    }
  }
}

/**
 * Nhận (claim) một stage job đủ điều kiện thực thi và cấp lease mới cho worker.
 * Với các run do n8n điều phối, job chỉ được nhận khi outbox đã ở trạng thái released hoặc sent.
 *
 * @param {string} workerOwnerId Mã định danh duy nhất của worker hiện tại.
 * @returns {Promise<object|null>} Bản ghi stage_job vừa được khóa hoặc null nếu hàng đợi rỗng.
 */
async function claim(workerOwnerId) {
  return db.transaction(async (tx) => {
    await recoverExpiredJobs(tx);

    const job = await tx.get(
      `SELECT j.*
       FROM stage_jobs j
       JOIN research_runs r ON r.id = j.run_id
       WHERE j.status IN ('queued', 'retry_waiting')
         AND j.available_at <= $1
         AND r.status IN ('queued', 'running')
         AND (
           r.orchestration = 'backend'
           OR EXISTS (
             SELECT 1
             FROM dispatch_outbox o
             WHERE o.job_id = j.id
               AND o.status IN ('released', 'sent')
           )
         )
       ORDER BY j.legacy_position
       LIMIT 1`,
      [runModel.now()],
    );

    if (!job) {
      return null;
    }

    const nowIso = runModel.now();
    const leaseUntilIso = new Date(Date.now() + LEASE_DURATION_MS).toISOString();

    await tx.run(
      `UPDATE stage_jobs
       SET status = 'running',
           attempts = attempts + 1,
           generation = generation + 1,
           locked_by = $1,
           locked_until = $2,
           heartbeat_at = $3,
           started_at = COALESCE(started_at, $4)
       WHERE id = $5`,
      [workerOwnerId, leaseUntilIso, nowIso, nowIso, job.id],
    );

    await tx.run(
      `UPDATE research_runs
       SET status = 'running',
           current_stage = $1,
           started_at = COALESCE(started_at, $2),
           updated_at = $3
       WHERE id = $4`,
      [job.stage, nowIso, nowIso, job.run_id],
    );

    await tx.run(
      `UPDATE dispatch_outbox
       SET status = 'sent',
           attempts = attempts + 1,
           sent_at = $1
       WHERE job_id = $2`,
      [nowIso, job.id],
    );

    await runModel.event(tx, job.run_id, job.stage, "job.running", `Running ${job.stage}`, {
      jobId: job.id,
      attempt: job.attempts + 1,
    });

    return tx.get("SELECT * FROM stage_jobs WHERE id = $1", [job.id]);
  });
}

/**
 * Xác minh worker hiện tại vẫn giữ đúng quyền sở hữu lease (locked_by + generation + chưa hết hạn).
 *
 * @param {object} tx Transaction PostgreSQL.
 * @param {object} job Bản ghi job đang xử lý.
 * @param {string} workerOwnerId Mã worker.
 * @returns {Promise<object|undefined>} Bản ghi job.id nếu còn hợp lệ.
 */
async function ownsLease(tx, job, workerOwnerId) {
  return tx.get(
    `SELECT j.id
     FROM stage_jobs j
     JOIN research_runs r ON r.id = j.run_id
     WHERE j.id = $1
       AND j.status = 'running'
       AND j.locked_by = $2
       AND j.generation = $3
       AND j.locked_until > $4
       AND r.status = 'running'`,
    [job.id, workerOwnerId, job.generation, runModel.now()],
  );
}

/**
 * Gia hạn thời gian giữ lease (heartbeat) khi job đang chạy lâu ngoài transaction.
 *
 * @param {object} job Bản ghi stage_job hiện tại.
 * @param {string} workerOwnerId Mã worker.
 * @returns {Promise<boolean>} True nếu gia hạn thành công (1 dòng được cập nhật).
 */
async function heartbeat(job, workerOwnerId) {
  const nowIso = runModel.now();
  const extendedLeaseUntil = new Date(Date.now() + LEASE_DURATION_MS).toISOString();

  const updateResult = await db.run(
    `UPDATE stage_jobs
     SET locked_until = $1,
         heartbeat_at = $2
     WHERE id = $3
       AND locked_by = $4
       AND generation = $5
       AND status = 'running'
       AND locked_until > $6`,
    [extendedLeaseUntil, nowIso, job.id, workerOwnerId, job.generation, nowIso],
  );

  return updateResult.changes === 1;
}

/**
 * Tải toàn bộ ngữ cảnh (snapshot đầu vào, kết quả các giai đoạn trước, nguồn hợp lệ và chunks)
 * để truyền vào handler của từng stage.
 *
 * @param {object} job Bản ghi stage_job sắp thực thi.
 * @param {AbortSignal} signal Tín hiệu hủy nếu hết giờ hoặc mất lease.
 * @param {object} [customProvider] Provider giả lập (chủ yếu dùng trong kiểm thử).
 * @returns {Promise<object>} Đối tượng ngữ cảnh đầy đủ cho stage handler.
 */
async function context(job, signal, customProvider) {
  const run = await runModel.find(job.run_id);
  const input = JSON.parse(run.input_snapshot_json);

  const latestPlanJob = await db.get(
    `SELECT output_json
     FROM stage_jobs
     WHERE run_id = $1 AND stage = 'planning' AND status = 'succeeded'
     ORDER BY legacy_position DESC
     LIMIT 1`,
    [run.id],
  );
  const latestEvaluationJob = await db.get(
    `SELECT output_json
     FROM stage_jobs
     WHERE run_id = $1 AND stage = 'evaluating' AND status = 'succeeded'
     ORDER BY legacy_position DESC
     LIMIT 1`,
    [run.id],
  );
  const latestCompositionJob = await db.get(
    `SELECT output_json
     FROM stage_jobs
     WHERE run_id = $1 AND stage = 'composing' AND status = 'succeeded'
     ORDER BY legacy_position DESC
     LIMIT 1`,
    [run.id],
  );

  const allSavedSources = await db.all(
    "SELECT * FROM source_versions WHERE run_id = $1 ORDER BY id",
    [run.id],
  );
  const allChunks = await db.all(
    `SELECT c.*, s.provider
     FROM source_chunks_v2 c
     JOIN source_versions s ON s.id = c.source_version_id
     WHERE c.run_id = $1`,
    [run.id],
  );

  const stageContext = {
    job,
    compositionPartial: latestCompositionJob
      ? JSON.parse(latestCompositionJob.output_json).partial === true
      : false,
    run,
    input,
    signal,
    provider: customProvider || defaultResearchProvider,
    plan: latestPlanJob ? JSON.parse(latestPlanJob.output_json).plan : null,
    previousEvaluation: latestEvaluationJob ? JSON.parse(latestEvaluationJob.output_json) : null,
    sources: allSavedSources,
    chunks: allChunks,
    analysis: await runModel.latestAnalysis(run.id),
    report: await db.get(
      `SELECT *
       FROM report_versions
       WHERE run_id = $1
       ORDER BY legacy_position DESC
       LIMIT 1`,
      [run.id],
    ),
    check() {
      if (signal.aborted) {
        throw defaultResearchProvider.fail("JOB_ABORTED", true);
      }
    },
  };

  // Các dòng nguồn lịch sử trong DB là bất biến; chỉ những nguồn đạt chuẩn mới đi tiếp vào các stage mới.
  stageContext.savedSources = allSavedSources;
  stageContext.sources = require("../services/source-relevance.service").eligibleSources(
    input,
    allSavedSources,
  );
  const eligibleSourceIds = new Set(stageContext.sources.map((source) => source.id));
  stageContext.chunks = stageContext.chunks.filter((chunk) =>
    eligibleSourceIds.has(chunk.source_version_id),
  );

  return stageContext;
}

/**
 * Xác định nhãn chất lượng kết quả của từng giai đoạn (độc lập với việc job chạy thành công).
 *
 * @param {string} stage Tên giai đoạn nghiên cứu.
 * @param {object} output Đầu ra của giai đoạn.
 * @returns {string} Nhãn qualityStatus.
 */
function stageQuality(stage, output) {
  switch (stage) {
    case "collecting":
      return output.sourceCount ? "accepted" : "insufficient";
    case "analyzing":
      return output.evidence.length ? "traceable" : "insufficient";
    case "evaluating":
      return output.coverage;
    case "composing":
      return output.partial ? "insufficient" : "pending_verification";
    case "verifying":
      return output.valid ? "verified" : "insufficient";
    default:
      return "planned";
  }
}

/**
 * Lưu danh sách nguồn mới thu thập và cắt nhỏ thành các đoạn (chunks) 1000 ký tự chồng lấn 100 ký tự.
 *
 * @param {object} tx Transaction hiện tại.
 * @param {object} job Bản ghi stage_job collecting.
 * @param {object} stageContext Ngữ cảnh stage.
 * @param {object} output Kết quả thô từ collecting.job.
 * @returns {Promise<object>} Kết quả tóm tắt đã chuẩn hóa để lưu vào stage_jobs.output_json.
 */
async function commitCollectingStage(tx, job, stageContext, output) {
  for (const source of output.sources) {
    await tx.run(
      `INSERT INTO source_versions(
         id, run_id, query, title, url, normalized_url, provider,
         original_content, display_content_vi, content_hash,
         language, translation_status, collected_at
       )
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT DO NOTHING`,
      [
        source.id,
        job.run_id,
        source.query,
        source.title,
        source.url,
        source.normalized_url,
        source.provider,
        source.original_content,
        source.display_content_vi,
        source.content_hash,
        source.language,
        source.translation_status,
        source.collected_at,
      ],
    );

    const savedSource = await tx.get(
      "SELECT id FROM source_versions WHERE run_id = $1 AND normalized_url = $2",
      [job.run_id, source.normalized_url],
    );

    for (let offset = 0; offset < source.original_content.length; offset += SOURCE_CHUNK_STEP) {
      await tx.run(
        `INSERT INTO source_chunks_v2(id, run_id, source_version_id, chunk_index, content)
         VALUES($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING`,
        [
          randomUUID(),
          job.run_id,
          savedSource.id,
          Math.floor(offset / SOURCE_CHUNK_STEP),
          source.original_content.slice(offset, offset + SOURCE_CHUNK_WINDOW),
        ],
      );
    }
  }

  const existingCount = output.existingSourceCount ?? stageContext.sources.length;
  return {
    sourceCount: existingCount + output.sources.length,
    warnings: output.warnings,
    provenance: output.sources.map((source) => ({ id: source.id, ...source.provenance })),
  };
}

/**
 * Kiểm tra lại xuất xứ từng mục bằng chứng với bảng source_chunks_v2 rồi lưu bản ghi analysis_versions.
 *
 * @param {object} tx Transaction hiện tại.
 * @param {object} job Bản ghi stage_job (analyzing hoặc evaluating).
 * @param {object} stageContext Ngữ cảnh stage.
 * @param {object} output Đầu ra của stage.
 * @param {string} timestamp Thời điểm ghi dữ liệu (ISO).
 */
async function commitAnalysisOrEvaluationStage(tx, job, stageContext, output, timestamp) {
  const isEvaluating = job.stage === "evaluating";
  const evidenceItems = isEvaluating
    ? JSON.parse(stageContext.analysis.evidence_json)
    : output.evidence;

  // Luôn xác minh mọi mục bằng chứng trước khi lưu xuống DB phải khớp nguyên văn với chunk bất biến của run.
  for (const evidenceItem of evidenceItems) {
    const chunk = await tx.get(
      `SELECT *
       FROM source_chunks_v2
       WHERE id = $1 AND run_id = $2 AND source_version_id = $3`,
      [evidenceItem.chunkId, job.run_id, evidenceItem.sourceVersionId],
    );

    const isProvenanceValid =
      chunk &&
      evidenceItem.runId === job.run_id &&
      Boolean(evidenceItem.originalQuote) &&
      evidenceItem.originalQuote.length <= MAX_QUOTE_LENGTH &&
      chunk.content.includes(evidenceItem.originalQuote);

    if (!isProvenanceValid) {
      throw defaultResearchProvider.fail("INVALID_EVIDENCE_PROVENANCE");
    }
  }

  await tx.run(
    `INSERT INTO analysis_versions(
       id, run_id, job_id, source_snapshot_hash,
       evidence_json, coverage_status, gaps_json, created_at
     )
     VALUES($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      randomUUID(),
      job.run_id,
      job.id,
      isEvaluating ? stageContext.analysis.source_snapshot_hash : output.sourceSnapshotHash,
      JSON.stringify(evidenceItems),
      isEvaluating ? output.coverage : "unavailable",
      JSON.stringify(isEvaluating ? output.gaps : []),
      timestamp,
    ],
  );
}

/**
 * Đánh dấu các bản báo cáo cũ là historical và chèn bản thảo mới ở trạng thái verifying.
 */
async function commitComposingStage(tx, job, output, timestamp) {
  await tx.run("UPDATE report_versions SET status = 'historical' WHERE run_id = $1", [job.run_id]);
  await tx.run(
    `INSERT INTO report_versions(
       id, run_id, job_id, analysis_version_id, content,
       references_json, citation_validation_json, status, created_at
     )
     VALUES($1, $2, $3, $4, $5, $6, $7, 'verifying', $8)`,
    [
      randomUUID(),
      job.run_id,
      job.id,
      output.analysisVersionId,
      output.content,
      JSON.stringify(output.references),
      "{}",
      timestamp,
    ],
  );
}

/**
 * Chốt trạng thái cuối cùng của research_runs sau khi hoàn tất giai đoạn verifying.
 */
async function finalizeRunAfterVerifying(tx, job, output, timestamp) {
  const isPartial = output.status === "partial";
  const finalErrorCode = isPartial ? output.reasonCodes?.[0] || "INSUFFICIENT_EVIDENCE" : null;
  const finalErrorMessage = isPartial
    ? "Research ended with evidence or citation verification gaps."
    : null;

  await tx.run(
    `UPDATE research_runs
     SET status = $1,
         completed_at = $2,
         updated_at = $3,
         error_code = $5,
         error_message = $6
     WHERE id = $4`,
    [output.status, timestamp, timestamp, job.run_id, finalErrorCode, finalErrorMessage],
  );

  const verificationMessage = output.valid
    ? "Citation validation finished"
    : "Citation validation found errors";

  await runModel.event(tx, job.run_id, job.stage, `run.${output.status}`, verificationMessage);
}

/**
 * Chuyển research_run sang giai đoạn tiếp theo (hoặc quay lại collecting nếu evaluating yêu cầu search_more).
 */
async function advanceRunToNextStage(tx, job, stageContext, output) {
  const shouldSearchMore = job.stage === "evaluating" && output.action === "search_more";
  const nextStage = shouldSearchMore ? "collecting" : STAGES[STAGES.indexOf(job.stage) + 1];
  const nextRound = stageContext.run.current_round + (shouldSearchMore ? 1 : 0);

  await tx.run(
    "UPDATE research_runs SET current_stage = $1, current_round = $2 WHERE id = $3",
    [nextStage, nextRound, job.run_id],
  );

  await runModel.enqueue(
    tx,
    job.run_id,
    nextStage,
    { round: nextRound },
    `${nextStage}:${nextRound}:${job.id}`,
  );
}

/**
 * Ghi nhận kết quả stage và đẩy sang stage kế tiếp trong CÙNG một transaction,
 * chỉ thực hiện khi xác minh worker vẫn đang giữ đúng lease.
 *
 * @param {object} job Bản ghi stage_job đã chạy xong.
 * @param {string} workerOwnerId Mã worker hiện tại.
 * @param {object} stageContext Ngữ cảnh của stage.
 * @param {object} rawOutput Dữ liệu trả về từ stage handler.
 * @returns {Promise<boolean>} True nếu commit thành công, false nếu đã mất quyền lease.
 */
async function commit(job, workerOwnerId, stageContext, rawOutput) {
  return db.transaction(async (tx) => {
    if (!(await ownsLease(tx, job, workerOwnerId))) {
      return false;
    }

    const nowIso = runModel.now();
    let stageOutput = rawOutput;

    // Bước 1: Lưu dữ liệu đặc thù của từng giai đoạn vào bảng tương ứng.
    if (job.stage === "collecting") {
      stageOutput = await commitCollectingStage(tx, job, stageContext, rawOutput);
    }
    if (job.stage === "analyzing" || job.stage === "evaluating") {
      await commitAnalysisOrEvaluationStage(tx, job, stageContext, stageOutput, nowIso);
    }
    if (job.stage === "composing") {
      await commitComposingStage(tx, job, stageOutput, nowIso);
    }
    if (job.stage === "verifying") {
      await tx.run(
        `UPDATE report_versions
         SET citation_validation_json = $1,
             status = $2
         WHERE id = $3 AND run_id = $4`,
        [JSON.stringify(stageOutput), stageOutput.status, stageContext.report.id, job.run_id],
      );
    }

    // Bước 2: Đánh dấu job hiện tại đã thành công và cập nhật mốc tiến độ của run.
    stageOutput.qualityStatus = stageQuality(job.stage, stageOutput);

    await tx.run(
      `UPDATE stage_jobs
       SET status = 'succeeded',
           output_json = $1,
           error_json = NULL,
           locked_by = NULL,
           locked_until = NULL,
           completed_at = $2
       WHERE id = $3`,
      [JSON.stringify(stageOutput), nowIso, job.id],
    );

    await tx.run(
      `UPDATE research_runs
       SET last_successful_stage = $1,
           updated_at = $2,
           error_code = NULL,
           error_message = NULL
       WHERE id = $3`,
      [job.stage, nowIso, job.run_id],
    );

    await runModel.event(tx, job.run_id, job.stage, "job.succeeded", `Finished ${job.stage}`, {
      jobId: job.id,
      warnings: stageOutput.warnings || [],
    });

    // Bước 3: Hoàn tất run nếu đây là verifying, ngược lại xếp hàng giai đoạn kế tiếp.
    if (job.stage === "verifying") {
      await finalizeRunAfterVerifying(tx, job, stageOutput, nowIso);
    } else {
      await advanceRunToNextStage(tx, job, stageContext, stageOutput);
    }

    return true;
  });
}

/**
 * Xử lý khi stage handler phát sinh lỗi: xếp lịch retry với exponential backoff nếu là lỗi tạm thời,
 * hoặc đánh dấu thất bại vĩnh viễn nếu là lỗi cấu hình/ngân sách/dữ liệu hay đã hết số lần thử.
 *
 * @param {object} job Bản ghi stage_job bị lỗi.
 * @param {string} workerOwnerId Mã worker.
 * @param {Error} error Lỗi bắt được từ handler.
 */
async function reject(job, workerOwnerId, error) {
  return db.transaction(async (tx) => {
    if (!(await ownsLease(tx, job, workerOwnerId))) {
      return;
    }

    const rawErrorCode = error.code || "";
    const isNonRetryableCode = NON_RETRYABLE_ERROR_PREFIX.test(rawErrorCode);
    const shouldScheduleRetry =
      error.retryable === true && !isNonRetryableCode && job.attempts < job.max_attempts;

    const safeErrorCode = SAFE_ERROR_CODE_PATTERN.test(rawErrorCode)
      ? rawErrorCode
      : "STAGE_FAILED";

    const safeErrorPayload = {
      code: safeErrorCode,
      message: shouldScheduleRetry
        ? `Stage ${job.stage} encountered a temporary error; retry scheduled (attempt ${job.attempts}/${job.max_attempts}).`
        : `Stage ${job.stage} stopped (${safeErrorCode}); review the error before retrying.`,
    };

    const retryAvailableAt = new Date(Date.now() + 1000 * 2 ** job.attempts).toISOString();
    const nowIso = runModel.now();

    await tx.run(
      `UPDATE stage_jobs
       SET status = $1,
           error_json = $2,
           available_at = $3,
           locked_by = NULL,
           locked_until = NULL,
           completed_at = $4
       WHERE id = $5`,
      [
        shouldScheduleRetry ? "retry_waiting" : "failed",
        JSON.stringify(safeErrorPayload),
        retryAvailableAt,
        shouldScheduleRetry ? null : nowIso,
        job.id,
      ],
    );

    await tx.run(
      `UPDATE research_runs
       SET status = $1,
           error_code = $2,
           error_message = $3,
           updated_at = $4,
           completed_at = $5
       WHERE id = $6`,
      [
        shouldScheduleRetry ? "running" : "failed",
        safeErrorCode,
        safeErrorPayload.message,
        nowIso,
        shouldScheduleRetry ? null : nowIso,
        job.run_id,
      ],
    );

    await runModel.event(
      tx,
      job.run_id,
      job.stage,
      shouldScheduleRetry ? "job.retry_waiting" : "job.failed",
      safeErrorPayload.message,
      { jobId: job.id, code: safeErrorCode },
    );
  });
}

/**
 * Thực thi tối đa một stage job trong hàng đợi.
 * Trong lúc handler chạy (ngoài transaction), worker gửi heartbeat định kỳ 5 giây để giữ lease
 * và gắn giới hạn timeout tối đa 8 phút cho mỗi stage.
 *
 * @param {object} [options={}] Tùy chọn owner, customProvider, handlers và signal dừng.
 * @returns {Promise<boolean>} True nếu đã nhận và xử lý 1 job, false nếu không có job nào sẵn sàng.
 */
async function runOnce({ owner = randomUUID(), customProvider, handlers, signal } = {}) {
  const job = await claim(owner);
  if (!job) {
    return false;
  }

  const localAbortController = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([signal, localAbortController.signal])
    : localAbortController.signal;

  const stageTimeoutTimer = setTimeout(
    () => localAbortController.abort(),
    MAX_STAGE_DURATION_MS,
  );

  let isHeartbeatInFlight = false;
  const heartbeatTimer = setInterval(async () => {
    if (isHeartbeatInFlight) {
      return;
    }
    isHeartbeatInFlight = true;
    try {
      const stillOwnsLease = await heartbeat(job, owner);
      if (!stillOwnsLease) {
        localAbortController.abort();
      }
    } catch {
      localAbortController.abort();
    } finally {
      isHeartbeatInFlight = false;
    }
  }, HEARTBEAT_INTERVAL_MS);

  try {
    const stageContext = await context(job, combinedSignal, customProvider);
    const stageHandler = handlers?.[job.stage] || require(`../jobs/${job.stage}.job`);
    const stageOutput = await stageHandler(stageContext);
    stageContext.check();
    await commit(job, owner, stageContext, stageOutput);
  } catch (error) {
    const reportedError = combinedSignal.aborted
      ? defaultResearchProvider.fail("JOB_ABORTED", true)
      : error;
    await reject(job, owner, reportedError);
  } finally {
    clearInterval(heartbeatTimer);
    clearTimeout(stageTimeoutTimer);
  }

  return true;
}

module.exports = { claim, heartbeat, runOnce, commit, context, reject };
