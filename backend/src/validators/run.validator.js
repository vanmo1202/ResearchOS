// Thứ tự cố định của 6 giai đoạn trong luồng nghiên cứu chuyên sâu (WF01).
const STAGES = ["planning", "collecting", "analyzing", "evaluating", "composing", "verifying"];

const IDEMPOTENCY_KEY_PATTERN = /^[\w.:/-]{1,160}$/;
const ALLOWED_LANGUAGES = ["vi", "en"];
const ALLOWED_ORCHESTRATIONS = ["backend", "n8n"];
const DEFAULT_NUMBER_OF_SOURCES = 12;
const MIN_SOURCES = 1;
const MAX_SOURCES = 30;

/**
 * Tạo lỗi chuẩn HTTP 400 với mã INVALID_INPUT khi dữ liệu đầu vào không hợp lệ.
 *
 * @param {string} message Thông báo lỗi trả về cho client.
 * @returns {Error}
 */
function invalid(message) {
  return Object.assign(new Error(message), {
    status: 400,
    code: "INVALID_INPUT",
  });
}

/**
 * Xác thực header Idempotency-Key (chỉ chứa ký tự an toàn, dài 1–160 ký tự).
 *
 * @param {string} value Giá trị Idempotency-Key.
 * @returns {string} Khóa hợp lệ.
 */
function key(value) {
  if (typeof value !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw invalid("Idempotency-Key is required (1–160 safe characters)");
  }
  return value;
}

/**
 * Kiểm tra và chuẩn hóa các tùy chọn khởi chạy một Research Run (ngôn ngữ, số nguồn, searchMore, orchestration).
 *
 * @param {object} [body={}] Dữ liệu tùy chọn từ request body.
 * @returns {{language: string, numberOfSources: number, searchMore: boolean, orchestration: string}}
 */
function options(body = {}) {
  if (!body || Array.isArray(body) || typeof body !== "object") {
    throw invalid("Expected JSON object");
  }

  const normalizedOptions = {
    language: body.language ?? "vi",
    numberOfSources: body.numberOfSources ?? DEFAULT_NUMBER_OF_SOURCES,
    searchMore: body.searchMore ?? true,
    orchestration: body.orchestration ?? "backend",
  };

  const isLanguageValid = ALLOWED_LANGUAGES.includes(normalizedOptions.language);
  const isSourceCountValid =
    Number.isInteger(normalizedOptions.numberOfSources) &&
    normalizedOptions.numberOfSources >= MIN_SOURCES &&
    normalizedOptions.numberOfSources <= MAX_SOURCES;
  const isSearchMoreValid = typeof normalizedOptions.searchMore === "boolean";
  const isOrchestrationValid = ALLOWED_ORCHESTRATIONS.includes(normalizedOptions.orchestration);

  if (!isLanguageValid || !isSourceCountValid || !isSearchMoreValid || !isOrchestrationValid) {
    throw invalid("Invalid run options");
  }

  return normalizedOptions;
}

module.exports = { STAGES, invalid, key, options };
