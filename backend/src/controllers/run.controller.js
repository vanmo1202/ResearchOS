/**
 * Controller xử lý các request HTTP của hệ thống lượt chạy nghiên cứu 6 giai đoạn (Research Runs).
 *
 * Nhiệm vụ:
 * - Liệt kê danh sách nghiên cứu kèm trạng thái lượt chạy mới nhất của chủ sở hữu.
 * - Tạo lượt chạy mới, theo dõi tiến độ, thử lại giai đoạn lỗi và hủy lượt chạy.
 * - Trả về danh sách nguồn (source_versions), bằng chứng (analysis_versions) và báo cáo (report_versions).
 * - Tiếp nhận điều phối job từ n8n WF01 (`dispatch`, `job`).
 */

const runService = require("../services/run.service");
const db = require("../config/database");
const runModel = require("../models/run.model");

const MAX_LISTED_REQUESTS = 200;

/**
 * Gửi phản hồi JSON thành công theo định dạng thống nhất `{ success: true, data }`.
 */
function sendSuccess(res, data, status = 200) {
  return res.status(status).json({ success: true, data });
}

/**
 * Liệt kê tối đa 200 yêu cầu nghiên cứu của người dùng hiện tại, kèm ID và trạng thái lượt chạy mới nhất.
 */
exports.list = async (req, res) => {
  const requests = await db.all(
    `SELECT
       r.*,
       (
         SELECT id
         FROM research_runs
         WHERE request_id = r.id
         ORDER BY legacy_position DESC
         LIMIT 1
       ) AS "latestRunId",
       (
         SELECT status
         FROM research_runs
         WHERE request_id = r.id
         ORDER BY legacy_position DESC
         LIMIT 1
       ) AS "runStatus"
     FROM requests r
     WHERE r.owner_id = $1
     ORDER BY r.created_at DESC
     LIMIT ${MAX_LISTED_REQUESTS}`,
    [req.owner],
  );
  sendSuccess(res, requests);
};

/**
 * Tạo lượt chạy nghiên cứu mới (HTTP 202 Accepted) với khóa chống gửi trùng `Idempotency-Key`.
 */
exports.create = async (req, res) => {
  const run = await runService.create(req.params.requestId, req.body, req.get("Idempotency-Key"));
  sendSuccess(
    res,
    {
      requestId: run.request_id,
      runId: run.id,
      status: run.status,
      orchestration: run.orchestration,
    },
    202,
  );
};

/**
 * Lấy ảnh chụp tiến độ chi tiết (6 giai đoạn, ngân sách, cảnh báo, khả năng thử lại) của lượt chạy.
 */
exports.progress = async (req, res) => {
  const snapshot = await runService.progress(req.params.requestId, req.params.runId);
  sendSuccess(res, snapshot);
};

/**
 * Đưa một giai đoạn lỗi hoặc dang dở vào hàng đợi để chạy lại (HTTP 202 Accepted).
 */
exports.retry = async (req, res) => {
  const queuedJob = await runService.retry(
    req.params.runId,
    req.body?.stage,
    req.get("Idempotency-Key"),
  );
  sendSuccess(res, runService.publicJob(queuedJob), 202);
};

/**
 * Hủy một lượt chạy nghiên cứu đang hoạt động.
 */
exports.cancel = async (req, res) => {
  const canceledRun = await runService.cancel(req.params.runId);
  sendSuccess(res, { runId: canceledRun.id, status: canceledRun.status });
};

/**
 * Trả về danh sách nguồn thu thập của lượt chạy, ghép thêm thông tin nguồn gốc (provenance)
 * từ các job `collecting` đã hoàn tất.
 */
exports.sources = async (req, res) => {
  await runService.requireRun(req.params.runId);

  const sourceRows = await db.all(
    `SELECT *
     FROM source_versions
     WHERE run_id = $1
     ORDER BY legacy_position`,
    [req.params.runId],
  );

  const collectingJobs = await db.all(
    `SELECT output_json
     FROM stage_jobs
     WHERE run_id = $1
       AND stage = 'collecting'
       AND status = 'succeeded'
     ORDER BY legacy_position`,
    [req.params.runId],
  );

  const provenanceBySourceId = new Map(
    collectingJobs
      .flatMap((job) => JSON.parse(job.output_json || "{}").provenance || [])
      .map((item) => [item.id, item]),
  );

  const formattedSources = sourceRows.map((source) => {
    const provenance = provenanceBySourceId.get(source.id) || null;
    const sourceStatus =
      source.provider === "mock" ? "mock" : provenance?.status || "unverified";

    return {
      ...source,
      provenance,
      canonicalUrl: provenance?.canonicalUrl || source.url,
      sourceStatus,
    };
  });

  sendSuccess(res, formattedSources);
};

/**
 * Trả về bản phân tích bằng chứng mới nhất và danh sách khoảng trống (gaps) của lượt chạy.
 */
exports.evidence = async (req, res) => {
  await runService.requireRun(req.params.runId);
  const analysis = await runModel.latestAnalysis(req.params.runId);

  if (!analysis) {
    return sendSuccess(res, { evidence: [], coverage_status: "unavailable" });
  }

  sendSuccess(res, {
    ...analysis,
    evidence: JSON.parse(analysis.evidence_json),
    gaps: JSON.parse(analysis.gaps_json),
  });
};

/**
 * Trả về các phiên bản báo cáo đã tạo của lượt chạy (mới nhất trước), đã parse JSON tham chiếu.
 */
exports.reports = async (req, res) => {
  await runService.requireRun(req.params.runId);
  const reportRows = await db.all(
    `SELECT *
     FROM report_versions
     WHERE run_id = $1
     ORDER BY legacy_position DESC`,
    [req.params.runId],
  );

  const formattedReports = reportRows.map((report) => ({
    ...report,
    references: JSON.parse(report.references_json),
    citationValidation: JSON.parse(report.citation_validation_json),
  }));

  sendSuccess(res, formattedReports);
};

/**
 * Endpoint nội bộ (WF01): xếp hàng thực thi một giai đoạn cụ thể của lượt chạy.
 */
exports.dispatch = async (req, res) => {
  const dispatchedJob = await runService.dispatch(
    req.params.runId,
    req.body?.stage,
    req.get("Idempotency-Key"),
  );
  sendSuccess(res, runService.publicJob(dispatchedJob), 202);
};

/**
 * Endpoint nội bộ (WF01): kiểm tra trạng thái hiện tại của một stage_job thuộc đúng runId.
 */
exports.job = async (req, res) => {
  const job = await db.get("SELECT * FROM stage_jobs WHERE id = $1", [req.params.jobId]);
  if (!job || job.run_id !== req.query.runId) {
    throw Object.assign(new Error("Job not found for run"), { status: 404 });
  }
  sendSuccess(res, runService.publicJob(job));
};
