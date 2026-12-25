/**
 * Model truy cập các bảng cốt lõi của hệ thống lượt chạy nghiên cứu 6 giai đoạn:
 * `research_runs`, `stage_jobs`, `analysis_versions`, `run_events` và `dispatch_outbox`.
 */

const { randomUUID } = require("node:crypto");
const db = require("../config/database");

/**
 * Trả về thời điểm hiện tại dạng chuỗi ISO-8601 (UTC).
 */
function now() {
  return new Date().toISOString();
}

/**
 * Tìm một lượt chạy nghiên cứu theo ID.
 */
function find(runId) {
  return db.get("SELECT * FROM research_runs WHERE id = $1", [runId]);
}

/**
 * Lấy toàn bộ danh sách job của một lượt chạy theo đúng thứ tự tạo.
 */
function jobs(runId) {
  return db.all("SELECT * FROM stage_jobs WHERE run_id = $1 ORDER BY legacy_position", [runId]);
}

/**
 * Lấy phiên bản phân tích bằng chứng mới nhất của một lượt chạy.
 */
function latestAnalysis(runId) {
  return db.get(
    `SELECT *
     FROM analysis_versions
     WHERE run_id = $1
     ORDER BY legacy_position DESC
     LIMIT 1`,
    [runId],
  );
}

/**
 * Ghi một sự kiện nhật ký tiến độ vào bảng `run_events` trong transaction hiện hành.
 */
async function event(tx, runId, stage, type, message, metadata = {}) {
  await tx.run(
    `INSERT INTO run_events (run_id, stage, event_type, message, metadata_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [runId, stage, type, message, JSON.stringify(metadata), now()],
  );
}

/**
 * Xếp một `stage_job` mới vào hàng đợi (chống tạo trùng bằng `idempotency_key`),
 * đồng thời ghi nhận sự kiện vào `dispatch_outbox` và `run_events` trong cùng một transaction.
 *
 * @param {object} tx - Transaction client PostgreSQL.
 * @param {string} runId - ID lượt chạy nghiên cứu.
 * @param {string} stage - Tên giai đoạn (planning, collecting, analyzing, evaluating, composing, verifying).
 * @param {object} input - Dữ liệu đầu vào JSON cho job.
 * @param {string} idempotencyKey - Khóa chống xếp hàng trùng cho cùng bước xử lý.
 * @returns {Promise<object>} Bản ghi stage_job (cũ nếu đã tồn tại, hoặc mới tạo).
 */
async function enqueue(tx, runId, stage, input, idempotencyKey) {
  const existingJob = await tx.get(
    "SELECT * FROM stage_jobs WHERE run_id = $1 AND idempotency_key = $2",
    [runId, idempotencyKey],
  );
  if (existingJob) {
    return existingJob;
  }

  const jobId = randomUUID();
  const timestamp = now();

  await tx.run(
    `INSERT INTO stage_jobs
       (id, run_id, stage, status, idempotency_key, input_json, created_at, available_at)
     VALUES ($1, $2, $3, 'queued', $4, $5, $6, $7)`,
    [jobId, runId, stage, idempotencyKey, JSON.stringify(input), timestamp, timestamp],
  );

  await tx.run(
    `INSERT INTO dispatch_outbox
       (id, run_id, job_id, event_type, payload_json, status, created_at)
     VALUES ($1, $2, $3, 'job.queued', $4, 'pending', $5)`,
    [randomUUID(), runId, jobId, JSON.stringify({ runId, jobId, stage }), timestamp],
  );

  await event(tx, runId, stage, "job.queued", `Queued ${stage}`, { jobId });
  return tx.get("SELECT * FROM stage_jobs WHERE id = $1", [jobId]);
}

module.exports = { find, jobs, latestAnalysis, event, enqueue, now };
