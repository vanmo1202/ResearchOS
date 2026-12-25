/**
 * Xác thực và phân quyền cho các endpoint nội bộ (`/internal/*`, `/internal/knowledge/*`)
 * dùng bởi hệ thống tự động hóa n8n (WF01–WF05).
 *
 * Bảo mật:
 * - So sánh `X-Internal-Api-Key` bằng `timingSafeEqual` để tránh lộ khóa qua timing attack.
 * - Luôn gắn chủ sở hữu từ biến môi trường `INTERNAL_RESEARCH_USER_ID`, không bao giờ tin owner từ body webhook.
 */

const { timingSafeEqual } = require("node:crypto");
const db = require("../config/database");

const MAX_RUN_ID_LENGTH = 100;

/**
 * Middleware xác thực khóa nội bộ `X-Internal-Api-Key` so với biến môi trường `INTERNAL_API_KEY`.
 */
function internalAuth(req, res, next) {
  const expectedKey = process.env.INTERNAL_API_KEY || "";
  const providedKey = req.get("X-Internal-Api-Key") || "";

  const isValidKey =
    Boolean(expectedKey) &&
    Buffer.byteLength(expectedKey) === Buffer.byteLength(providedKey) &&
    timingSafeEqual(Buffer.from(expectedKey), Buffer.from(providedKey));

  if (!isValidKey) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }
  next();
}

/**
 * Tìm một tài khoản người dùng đang ở trạng thái `active` theo ID.
 */
async function activeUser(userId) {
  if (!userId) {
    return null;
  }
  return db.get("SELECT id, name, email, role FROM users WHERE id = $1 AND status = 'active'", [
    userId,
  ]);
}

/**
 * Middleware ánh xạ request nội bộ về tài khoản automation đã cấu hình (`INTERNAL_RESEARCH_USER_ID`).
 * Nếu tài khoản chưa cấu hình hoặc đã bị khóa, trả HTTP 503.
 */
async function internalResearchOwner(req, res, next) {
  try {
    const user = await activeUser(process.env.INTERNAL_RESEARCH_USER_ID);
    if (!user) {
      return res
        .status(503)
        .json({ success: false, error: "Active internal research owner required" });
    }
    req.owner = user.id;
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Middleware kiểm tra `runId` thuộc quyền sở hữu của tài khoản automation trước khi dispatch hoặc đọc job.
 */
async function internalRunAccess(req, res, next) {
  try {
    const runId = req.params.runId || req.query.runId;
    const isValidRunId = typeof runId === "string" && runId.length <= MAX_RUN_ID_LENGTH;

    const ownedRun = isValidRunId
      ? await db.get(
          `SELECT r.id
           FROM research_runs r
           JOIN requests q ON q.id = r.request_id
           WHERE r.id = $1 AND q.owner_id = $2`,
          [runId, req.owner],
        )
      : null;

    if (!ownedRun) {
      return res.status(404).json({ success: false, error: "Run not found" });
    }
    next();
  } catch (error) {
    next(error);
  }
}

module.exports = { internalAuth, activeUser, internalResearchOwner, internalRunAccess };
