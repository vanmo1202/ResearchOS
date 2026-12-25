const MAX_PORT = 65535;
const MAX_RETRY_COUNT = 10;

/**
 * Đọc biến môi trường dạng số nguyên dương trong khoảng [1, maximum].
 *
 * @param {string} envName Tên biến môi trường.
 * @param {number} fallbackValue Giá trị mặc định khi chưa cấu hình.
 * @param {number} maximum Giới hạn trên cho phép.
 * @returns {number}
 */
function positiveInteger(envName, fallbackValue, maximum) {
  const rawValue = process.env[envName];
  if (rawValue === undefined || rawValue === "") {
    return fallbackValue;
  }

  const parsedNumber = Number(rawValue);
  if (!Number.isInteger(parsedNumber) || parsedNumber < 1 || parsedNumber > maximum) {
    throw new Error(`${envName} must be an integer between 1 and ${maximum}`);
  }
  return parsedNumber;
}

/**
 * Đọc biến môi trường dạng boolean ("true" hoặc "false").
 */
function parseBooleanEnv(env, envName, fallbackValue) {
  const normalizedValue = (env[envName] ?? String(fallbackValue)).trim().toLowerCase();
  if (normalizedValue !== "true" && normalizedValue !== "false") {
    throw new Error(`${envName} must be true or false`);
  }
  return normalizedValue === "true";
}

/**
 * Đọc biến môi trường HTTP_RETRY_COUNT trong khoảng [0, 10].
 */
function parseRetryCountEnv(env) {
  const rawValue = env.HTTP_RETRY_COUNT ?? "2";
  const parsedNumber = Number(rawValue);
  if (!Number.isInteger(parsedNumber) || parsedNumber < 0 || parsedNumber > MAX_RETRY_COUNT) {
    throw new Error("HTTP_RETRY_COUNT must be an integer between 0 and 10");
  }
  return parsedNumber;
}

/**
 * Kiểm tra và trả về toàn bộ cấu hình vận hành của Backend từ biến môi trường.
 * Sẽ ném lỗi ngay lúc khởi động nếu tắt mock nhưng thiếu khóa API tương ứng.
 *
 * @param {object} [env=process.env] Tập biến môi trường cần kiểm tra.
 * @returns {object} Đối tượng cấu hình đã xác thực.
 */
function getSettings(env = process.env) {
  const settings = {
    port: Number(env.PORT || 3000),
    mockLlm: parseBooleanEnv(env, "MOCK_LLM", true),
    mockSearch: parseBooleanEnv(env, "MOCK_SEARCH", true),
    llmProvider: (env.LLM_PROVIDER || "gemini").trim().toLowerCase(),
    searchProvider: (env.SEARCH_PROVIDER || "tavily").trim().toLowerCase(),
    httpTimeoutMs: positiveInteger("HTTP_TIMEOUT_MS", 30000, 300000),
    retryCount: parseRetryCountEnv(env),
    retryBaseDelayMs: positiveInteger("HTTP_RETRY_BASE_DELAY_MS", 500, 60000),
  };

  if (!Number.isInteger(settings.port) || settings.port < 0 || settings.port > MAX_PORT) {
    throw new Error("PORT must be a valid port");
  }
  if (!settings.mockLlm && (!env.GEMINI_API_KEY || !env.GEMINI_API_KEY.trim())) {
    throw new Error("Missing GEMINI_API_KEY while MOCK_LLM=false");
  }
  if (
    !settings.mockSearch &&
    settings.searchProvider === "tavily" &&
    (!env.TAVILY_API_KEY || !env.TAVILY_API_KEY.trim())
  ) {
    throw new Error("Missing TAVILY_API_KEY while MOCK_SEARCH=false");
  }

  return settings;
}

module.exports = { positiveInteger, getSettings };
