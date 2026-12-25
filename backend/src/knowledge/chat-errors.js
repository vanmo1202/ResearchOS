/**
 * Chuẩn hóa lỗi và ghi log an toàn cho AI Research Chat.
 *
 * Nguyên tắc bảo mật:
 * - Chỉ trả về các mã lỗi và thông báo cố định bằng tiếng Việt cho người dùng/API.
 * - Tuyệt đối không ghi log hoặc trả ra API key, prompt, nội dung PDF hay response thô từ provider.
 */

const VALID_STAGES = new Set([
  "planning",
  "searching",
  "reading",
  "answering",
  "validating",
  "retrieving",
]);

const ERROR_MESSAGES = {
  TAVILY_AUTH_FAILED: "Tavily không xác thực được. Quản trị viên cần kiểm tra cấu hình tìm kiếm.",
  TAVILY_QUOTA_EXCEEDED: "Tavily đã đạt hạn mức hoặc giới hạn tốc độ. Vui lòng thử lại sau.",
  TAVILY_NETWORK_ERROR:
    "Không kết nối được Tavily. Vui lòng kiểm tra trạng thái trước khi thử lại.",
  TAVILY_PROVIDER_ERROR: "Tavily tạm thời không khả dụng. Vui lòng thử lại sau.",
  TAVILY_INVALID_RESPONSE: "Tavily trả dữ liệu không hợp lệ. Chưa thể sử dụng kết quả tìm kiếm.",
  GEMINI_AUTH_FAILED: "Gemini không xác thực được. Quản trị viên cần kiểm tra cấu hình AI.",
  GEMINI_QUOTA_EXHAUSTED: "Hạn mức Gemini không đủ để tổng hợp câu trả lời. Vui lòng thử lại sau.",
  GEMINI_RATE_LIMITED: "Gemini đang giới hạn tốc độ. Vui lòng thử lại sau.",
  GEMINI_MODEL_NOT_FOUND:
    "Mô hình Gemini hiện cấu hình không khả dụng. Quản trị viên cần kiểm tra model.",
  GEMINI_NETWORK_ERROR:
    "Không kết nối được Gemini. Vui lòng kiểm tra trạng thái trước khi thử lại.",
  GEMINI_PROVIDER_ERROR: "Gemini tạm thời không thể tổng hợp câu trả lời. Vui lòng thử lại sau.",
  GEMINI_INVALID_JSON: "Gemini trả dữ liệu không đúng JSON; câu trả lời chưa được lưu.",
  GEMINI_OUTPUT_TRUNCATED:
    "Gemini chưa hoàn tất câu trả lời trong giới hạn đầu ra. Hãy thu hẹp câu hỏi trước khi gửi lại.",
  GEMINI_OUTPUT_BLOCKED: "Gemini không cung cấp câu trả lời hoàn chỉnh cho lượt này.",
  CHAT_INVALID_SCHEMA: "Câu trả lời AI không đúng cấu trúc bằng chứng; chưa được lưu.",
  CHAT_CITATION_REJECTED: "Không xác minh được trích dẫn; câu trả lời chưa được lưu.",
  CHAT_SOURCE_CHANGED: "Nguồn hoặc quyền truy cập đã thay đổi. Hãy kiểm tra trước khi thử lại.",
  AUTO_CHAT_BUDGET_EXCEEDED: "Đã đạt ngân sách Auto Chat. Vui lòng thử lại sau hoặc tắt Internet.",
  CHAT_TIMEOUT: "Lượt xử lý đã hết thời gian. Hãy kiểm tra lịch sử trước khi thử lại.",
  CHAT_FAILED: "Chưa thể hoàn tất lượt trả lời. Hãy kiểm tra trạng thái trước khi thử lại.",
};

/**
 * Phân loại lỗi nội bộ dựa trên tên lỗi hoặc thông báo chuẩn của hệ thống.
 *
 * @param {Error} error - Đối tượng lỗi phát sinh.
 * @returns {string|null} Mã lỗi chuẩn hoặc null nếu chưa xác định được.
 */
function classifyInternalError(error) {
  const message = error.message || "";

  if (error.name === "AbortError" || error.name === "TimeoutError") {
    return "CHAT_TIMEOUT";
  }
  if (message === "Chat deadline exceeded; retry manually") {
    return "CHAT_TIMEOUT";
  }
  if (/Citation integrity check failed|Trích đoạn web không phù hợp/.test(message)) {
    return "CHAT_CITATION_REJECTED";
  }
  if (
    /Invalid grounded response|Invalid response text|Response has no evidence|Invalid citation/.test(
      message,
    )
  ) {
    return "CHAT_INVALID_SCHEMA";
  }
  if (
    /Source changed during chat|Memory no longer valid|Document detached|Chat lease expired/.test(
      message,
    )
  ) {
    return "CHAT_SOURCE_CHANGED";
  }
  return null;
}

/**
 * Chuyển đổi mã HTTP hoặc lỗi vận chuyển từ Gemini sang mã lỗi cố định.
 *
 * @param {Error} error - Lỗi từ Gemini SDK/HTTP.
 * @param {number} status - Mã HTTP status (nếu có).
 * @returns {string} Mã lỗi Gemini chuẩn.
 */
function classifyGeminiError(error, status) {
  if (status === 401 || status === 403 || error.message === "GEMINI_API_KEY is not configured") {
    return "GEMINI_AUTH_FAILED";
  }
  if (status === 404) {
    return "GEMINI_MODEL_NOT_FOUND";
  }
  if (status === 429) {
    return "GEMINI_RATE_LIMITED";
  }
  if (error.message === "Gemini returned invalid JSON") {
    return "GEMINI_INVALID_JSON";
  }
  if (error.name === "TypeError") {
    return "GEMINI_NETWORK_ERROR";
  }
  return "GEMINI_PROVIDER_ERROR";
}

/**
 * Chuyển đổi mã HTTP hoặc lỗi vận chuyển từ Tavily sang mã lỗi cố định.
 *
 * @param {Error} error - Lỗi từ Tavily HTTP.
 * @param {number} status - Mã HTTP status (nếu có).
 * @returns {string} Mã lỗi Tavily chuẩn.
 */
function classifyTavilyError(error, status) {
  if (status === 401 || status === 403) {
    return "TAVILY_AUTH_FAILED";
  }
  if (status === 429 || status === 432 || status === 433) {
    return "TAVILY_QUOTA_EXCEEDED";
  }
  if (error.name === "TypeError") {
    return "TAVILY_NETWORK_ERROR";
  }
  return "TAVILY_PROVIDER_ERROR";
}

/**
 * Tạo bản mô tả lỗi an toàn để lưu vào research_json của tin nhắn và trả ra API.
 *
 * @param {Error} error - Lỗi gốc cần phân tích.
 * @param {{ provider?: string, stage?: string }} options - Ngữ cảnh provider và bước xử lý hiện tại.
 * @returns {{ code: string, message: string, stage: string, provider?: string, providerStatus?: number }}
 */
function describe(error, { provider, stage = "answering" } = {}) {
  const effectiveProvider = error.provider || provider;
  const effectiveStage = VALID_STAGES.has(error.stage) ? error.stage : stage;
  const httpStatus = Number(error.status);

  // Bước 1: Ưu tiên mã lỗi đã được gắn sẵn nếu nằm trong danh mục cho phép
  let code = Object.hasOwn(ERROR_MESSAGES, error.code) ? error.code : null;

  // Bước 2: Phân loại theo nhóm lỗi nội bộ (timeout, citation, schema, nguồn thay đổi)
  if (!code) {
    code = classifyInternalError(error);
  }

  // Bước 3: Phân loại theo provider gọi ngoài (Gemini hoặc Tavily)
  if (!code && effectiveProvider === "gemini") {
    code = classifyGeminiError(error, httpStatus);
  }
  if (!code && effectiveProvider === "tavily") {
    code = classifyTavilyError(error, httpStatus);
  }

  if (!code) {
    code = "CHAT_FAILED";
  }

  const detail = {
    code,
    message: ERROR_MESSAGES[code],
    stage: effectiveStage,
  };

  const isExternalProvider = effectiveProvider === "gemini" || effectiveProvider === "tavily";
  if (isExternalProvider) {
    detail.provider = effectiveProvider;
    if (Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599) {
      detail.providerStatus = httpStatus;
    }
  }

  return detail;
}

/**
 * Ghi log có cấu trúc chỉ gồm mã lỗi, bước xử lý và mã HTTP của provider (không lộ dữ liệu nhạy cảm).
 *
 * @param {object} detail - Kết quả trả về từ describe().
 */
function log(detail) {
  const { code, stage, provider, providerStatus } = detail;
  console.warn("[AutoChat]", JSON.stringify({ code, stage, provider, providerStatus }));
}

module.exports = { describe, log };
