const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const DEFAULT_RETRY_COUNT = 2;
const DEFAULT_BASE_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 120000;

/**
 * Kiểm tra mã trạng thái HTTP có phải lỗi tạm thời (rate limit hoặc lỗi máy chủ 5xx) hay không.
 *
 * @param {number} status Mã trạng thái HTTP.
 * @returns {boolean}
 */
function transientStatus(status) {
  return TRANSIENT_HTTP_STATUSES.has(status);
}

/**
 * Đọc số lần retry mặc định từ biến môi trường HTTP_RETRY_COUNT.
 */
function resolveDefaultRetryCount() {
  const parsedValue = Number(process.env.HTTP_RETRY_COUNT);
  if (Number.isInteger(parsedValue) && parsedValue >= 0) {
    return parsedValue;
  }
  return DEFAULT_RETRY_COUNT;
}

/**
 * Đọc độ trễ cơ sở (ms) từ biến môi trường HTTP_RETRY_BASE_DELAY_MS.
 */
function resolveDefaultBaseDelay() {
  const parsedValue = Number(process.env.HTTP_RETRY_BASE_DELAY_MS);
  if (Number.isInteger(parsedValue) && parsedValue > 0) {
    return parsedValue;
  }
  return DEFAULT_BASE_DELAY_MS;
}

/**
 * Thực thi một hàm bất đồng bộ kèm cơ chế retry theo cấp số nhân (exponential backoff).
 * Chỉ thử lại khi `shouldRetry(error)` trả về true; ưu tiên thời gian chờ `error.retryAfterMs` nếu provider có cung cấp.
 *
 * @param {Function} operation Hàm async cần thực thi (nhận tham số attempt từ 0).
 * @param {object} [options={}] Cấu hình label, shouldRetry, retryCount, baseDelay, jitterMs, onRetry.
 * @returns {Promise<*>} Kết quả của operation nếu thành công.
 */
async function withRetry(
  operation,
  {
    label = "HTTP",
    shouldRetry = () => false,
    retryCount: configuredRetries,
    baseDelay: configuredDelay,
    jitterMs = 0,
    onRetry,
  } = {},
) {
  const retryCount = configuredRetries ?? resolveDefaultRetryCount();
  const baseDelay = configuredDelay ?? resolveDefaultBaseDelay();

  let lastError;
  for (let attempt = 0; attempt <= retryCount; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= retryCount || !shouldRetry(error)) {
        throw error;
      }

      const backoffDelay = baseDelay * 2 ** attempt + Math.floor(Math.random() * jitterMs);
      const delayMs = error.retryAfterMs ?? backoffDelay;

      // Tránh ngủ vô hạn nếu máy chủ yêu cầu chờ quá 2 phút; trả lỗi ngay để caller xử lý.
      if (delayMs > MAX_RETRY_DELAY_MS) {
        throw error;
      }

      onRetry?.({ attempt, delay: delayMs, error });
      console.warn(`[${label}] Retrying after transient error (attempt ${attempt + 1})`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw lastError;
}

module.exports = { withRetry, transientStatus };
