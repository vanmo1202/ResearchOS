const MAX_ERROR_DETAIL_LENGTH = 20000;
const QUOTA_EXHAUSTED_PATTERN =
  /per.?day|daily|billing|quota[_ ]exhausted|quota[_ ]exceeded|quotaValue["\s:]+0\b|limit["\s:]+0\b/i;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RETRYABLE_ERROR_NAMES = new Set(["AbortError", "TimeoutError", "TypeError"]);

/**
 * Phân tích header HTTP `Retry-After` (dạng số giây hoặc chuỗi thời gian HTTP-date)
 * sang số mili-giây cần chờ trước khi thử lại.
 *
 * @param {string|null|undefined} headerValue Giá trị header Retry-After.
 * @param {number} [nowMs=Date.now()] Mốc thời gian hiện tại (ms).
 * @returns {number|undefined} Số mili-giây cần chờ hoặc undefined nếu header không hợp lệ.
 */
function retryAfterMilliseconds(headerValue, nowMs = Date.now()) {
  if (!headerValue) {
    return undefined;
  }

  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const parsedTimestamp = Date.parse(headerValue);
  if (Number.isFinite(parsedTimestamp)) {
    return Math.max(0, parsedTimestamp - nowMs);
  }
  return undefined;
}

/**
 * Chuyển phản hồi lỗi HTTP từ Gemini thành đối tượng Error có mã lỗi rõ ràng,
 * phân biệt giữa giới hạn tốc độ tạm thời (GEMINI_RATE_LIMITED) và hết hạn mức ngày/tài khoản (GEMINI_QUOTA_EXHAUSTED).
 * Không bao giờ để lọt dữ liệu thô nhạy cảm của provider ra ngoài hàm này.
 *
 * @param {Response} response Đối tượng Response từ fetch().
 * @returns {Promise<Error>}
 */
async function geminiResponseError(response) {
  const error = new Error(`Gemini API request failed (HTTP ${response.status})`);
  error.status = response.status;
  error.retryAfterMs = retryAfterMilliseconds(response.headers?.get("retry-after"));

  if (response.status === 429) {
    let payload;
    try {
      payload = await response.json();
    } catch {
      // Không để dữ liệu lỗi thô lọt ra ngoài nếu không parse được JSON.
    }

    // Riêng mã RESOURCE_EXHAUSTED vẫn có thể là nghẽn tạm thời; chỉ xem là hết quota khi có dấu hiệu ngày/billing/limit=0.
    const serializedDetail = JSON.stringify(payload?.error || {}).slice(0, MAX_ERROR_DETAIL_LENGTH);
    const isQuotaExhausted = QUOTA_EXHAUSTED_PATTERN.test(serializedDetail);

    if (isQuotaExhausted) {
      error.code = "GEMINI_QUOTA_EXHAUSTED";
      error.message = "Hạn mức Gemini hiện không đủ để tiếp tục phân tích bằng chứng.";
      error.retryable = false;
    } else {
      error.code = "GEMINI_RATE_LIMITED";
      error.message = "Gemini đang giới hạn tốc độ. Vui lòng thử lại sau.";
      error.retryable = true;
    }
    return error;
  }

  try {
    await response.body?.cancel();
  } catch {
    // Phản hồi đã được đóng trước đó.
  }

  return error;
}

/**
 * Kiểm tra xem một lỗi từ quá trình gọi Gemini có thể thử lại an toàn hay không.
 */
function retryableGeminiError(error) {
  if (error.retryable === false) {
    return false;
  }
  return RETRYABLE_HTTP_STATUSES.has(error.status) || RETRYABLE_ERROR_NAMES.has(error.name);
}

module.exports = { retryAfterMilliseconds, geminiResponseError, retryableGeminiError };
