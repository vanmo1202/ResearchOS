const { createHash } = require("node:crypto");
const db = require("../config/database");

const MAX_ID_LENGTH = 100;
const MAX_FTS_QUERY_TERMS = 24;

/**
 * Tạo mã băm SHA-256 hex cho một chuỗi văn bản.
 */
function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Trả về thời điểm hiện tại theo định dạng ISO-8601 UTC.
 */
function now() {
  return new Date().toISOString();
}

/**
 * Tạo đối tượng lỗi an toàn thuộc phân hệ Knowledge (được middleware lỗi cho phép trả thông điệp ra client).
 *
 * @param {string} message Thông báo lỗi thân thiện.
 * @param {number} [status=400] Mã HTTP status.
 * @param {string} [code] Mã lỗi nghiệp vụ tùy chọn.
 * @returns {Error}
 */
function fail(message, status = 400, code) {
  return Object.assign(new Error(message), { status, code, safeKnowledge: true });
}

/**
 * Kiểm tra một điều kiện nghiệp vụ; nếu sai thì ném lỗi an toàn ngay lập tức.
 */
function check(condition, message, status = 400) {
  if (!condition) {
    throw fail(message, status);
  }
}

/**
 * Middleware bảo vệ các route Knowledge: yêu cầu đã đăng nhập và đảm bảo req.body là JSON object hợp lệ.
 */
function guard(req, res, next) {
  if (!req.user) {
    return next(fail("Vui lòng đăng nhập.", 401));
  }
  if (req.body === undefined) {
    req.body = {};
  }
  if (!req.body || Array.isArray(req.body) || typeof req.body !== "object") {
    return next(fail("Invalid request body"));
  }
  next();
}

/**
 * Tải bản ghi nghiên cứu từ bảng requests và xác minh quyền sở hữu nếu có truyền ownerId.
 *
 * @param {string} researchId Mã nghiên cứu.
 * @param {string} [ownerId] ID người dùng hiện tại (nếu khác chủ sở hữu sẽ trả 404 để tránh lộ tồn tại).
 * @returns {Promise<object>} Bản ghi từ bảng requests.
 */
async function research(researchId, ownerId) {
  check(typeof researchId === "string" && researchId.length <= MAX_ID_LENGTH, "Invalid research ID");
  const row = await db.get("SELECT * FROM requests WHERE id = $1", [researchId]);
  check(row, "Research request not found", 404);
  if (ownerId !== undefined) {
    check(row.owner_id === ownerId, "Research request not found", 404);
  }
  return row;
}

/**
 * Tải bản ghi tài liệu PDF thuộc sở hữu của người dùng (chưa bị xóa mềm).
 * Nếu `requireReady = true`, chỉ chấp nhận tài liệu đã lập chỉ mục xong (status = 'ready').
 *
 * @param {string} documentId UUID của tài liệu PDF.
 * @param {string} ownerId ID người dùng sở hữu.
 * @param {boolean} [requireReady=false] Yêu cầu trạng thái ready hay không.
 * @returns {Promise<object>} Bản ghi từ bảng documents.
 */
async function document(documentId, ownerId, requireReady = false) {
  const row = await db.get(
    `SELECT *
     FROM documents
     WHERE id = $1
       AND owner_id = $2
       AND deleted_at IS NULL`,
    [documentId, ownerId],
  );
  check(row, "Document not found", 404);
  if (requireReady) {
    check(row.status === "ready", "Document not ready", 409);
  }
  return row;
}

/**
 * Kiểm tra chuỗi văn bản đầu vào không rỗng và không vượt quá độ dài tối đa.
 */
function text(value, maxLength = 2000) {
  check(
    typeof value === "string" && value.trim().length > 0 && value.length <= maxLength,
    "Invalid text",
  );
  return value.trim();
}

/**
 * Kiểm tra và khử trùng lặp một mảng mã định danh tham chiếu (ví dụ danh sách documentIds).
 */
function ids(value, maxCount = 12) {
  check(
    Array.isArray(value) &&
      value.length <= maxCount &&
      value.every((itemId) => typeof itemId === "string" && itemId.length <= MAX_ID_LENGTH),
    "Invalid reference IDs",
  );
  return [...new Set(value)];
}

/**
 * Trích tối đa 24 từ khóa có độ dài >= 2 ký tự để phục vụ truy vấn tìm kiếm toàn văn (FTS).
 */
function match(query) {
  const words =
    String(query)
      .normalize("NFKC")
      .match(/[\p{L}\p{N}]{2,}/gu) || [];
  return [...new Set(words)].slice(0, MAX_FTS_QUERY_TERMS).join(" ");
}

/**
 * Chuẩn hóa chuỗi Unicode (NFKC) và gom các khoảng trắng liên tiếp thành một dấu cách.
 */
function normalize(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim();
}

module.exports = {
  db,
  hash,
  now,
  fail,
  check,
  guard,
  research,
  document,
  text,
  ids,
  match,
  normalize,
};
