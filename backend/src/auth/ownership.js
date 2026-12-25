/**
 * Middleware phân quyền sở hữu (Ownership Authorization) cho các endpoint nghiên cứu `/api/research/*`.
 *
 * Nguyên tắc:
 * - Từ đường dẫn URL (theo requestId, runId hoặc reportId), luôn truy ngược về bảng `requests`
 *   để xác minh `owner_id === req.owner`.
 * - Nếu tài nguyên không tồn tại hoặc thuộc người khác, luôn trả chung HTTP 404 (tránh lộ sự tồn tại ID).
 */

const db = require("../config/database");

/**
 * Tạo lỗi HTTP 404 chuẩn khi không tìm thấy tài nguyên hoặc không đủ quyền truy cập.
 */
function createNotFoundError() {
  return Object.assign(new Error("Resource not found"), { status: 404 });
}

/**
 * Kiểm tra yêu cầu nghiên cứu có thuộc chủ sở hữu hiện tại hay không.
 *
 * @param {string} requestId - ID của nghiên cứu.
 * @param {string} ownerId - ID người dùng hiện tại.
 */
async function requestOwner(requestId, ownerId) {
  const owned = await db.get("SELECT 1 FROM requests WHERE id = $1 AND owner_id = $2", [
    requestId,
    ownerId,
  ]);
  if (!owned) {
    throw createNotFoundError();
  }
}

/**
 * Middleware kiểm tra quyền sở hữu cho mọi đường dẫn con dưới `/api/research`:
 * - `/runs/:runId/...`: tra `request_id` từ `research_runs` rồi kiểm tra chủ sở hữu.
 * - `/reports/:reportId/...`: tra `request_id` qua `report_versions -> research_runs`.
 * - `/:requestId/...`: kiểm tra trực tiếp chủ sở hữu `requestId` (và nếu có `runs/:runId`, kiểm tra khớp cặp).
 */
async function researchAccess(req, res, next) {
  try {
    const pathSegments = req.path.split("/").filter(Boolean);
    if (pathSegments.length === 0) {
      return next();
    }

    const [firstSegment, secondSegment, thirdSegment] = pathSegments;

    if (firstSegment === "runs") {
      const run = await db.get("SELECT request_id FROM research_runs WHERE id = $1", [secondSegment]);
      if (!run) {
        throw createNotFoundError();
      }
      await requestOwner(run.request_id, req.owner);
    } else if (firstSegment === "reports") {
      const report = await db.get(
        `SELECT r.request_id
         FROM report_versions v
         JOIN research_runs r ON r.id = v.run_id
         WHERE v.id = $1`,
        [secondSegment],
      );
      if (!report) {
        throw createNotFoundError();
      }
      await requestOwner(report.request_id, req.owner);
    } else {
      await requestOwner(firstSegment, req.owner);
      if (secondSegment === "runs" && thirdSegment) {
        const runBelongsToRequest = await db.get(
          "SELECT 1 FROM research_runs WHERE id = $1 AND request_id = $2",
          [thirdSegment, firstSegment],
        );
        if (!runBelongsToRequest) {
          throw createNotFoundError();
        }
      }
    }

    next();
  } catch (error) {
    next(error);
  }
}

module.exports = { researchAccess, requestOwner };
