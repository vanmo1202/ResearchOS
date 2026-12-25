const logger = require("../../utils/logger");
const { withRetry, transientStatus } = require("../../utils/httpRetry");

const TAVILY_SEARCH_ENDPOINT = "https://api.tavily.com/search";
const DEFAULT_HTTP_TIMEOUT_MS = 30000;
const RETRYABLE_ERROR_NAMES = new Set(["AbortError", "TimeoutError", "TypeError"]);

/**
 * Tạo tín hiệu timeout cho yêu cầu gọi Tavily, kết hợp với signal hủy bên ngoài nếu có.
 */
function buildRequestSignal(timeoutMs, externalSignal) {
  const effectiveTimeoutMs =
    timeoutMs ?? Number(process.env.HTTP_TIMEOUT_MS || DEFAULT_HTTP_TIMEOUT_MS);
  const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);

  if (externalSignal) {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  return timeoutSignal;
}

/**
 * Gọi Tavily Search API với cơ chế retry cho lỗi tạm thời (429/5xx/mạng)
 * và chuẩn hóa kết quả sang định dạng nguồn dùng chung của Backend.
 *
 * @param {string} query Chuỗi truy vấn tìm kiếm.
 * @param {object} options Tùy chọn { maxResults, retryCount, timeoutMs, signal }.
 * @returns {Promise<Array<object>>} Mảng kết quả gồm title, url, snippet, content và provider.
 */
async function search(query, { maxResults, retryCount, timeoutMs, signal }) {
  try {
    if (!process.env.TAVILY_API_KEY) {
      throw new Error("TAVILY_API_KEY is required when MOCK_SEARCH=false");
    }

    const response = await withRetry(
      async () => {
        const httpResponse = await fetch(TAVILY_SEARCH_ENDPOINT, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${process.env.TAVILY_API_KEY}`,
          },
          signal: buildRequestSignal(timeoutMs, signal),
          body: JSON.stringify({
            query,
            max_results: maxResults,
            search_depth: "basic",
            include_answer: false,
            include_raw_content: "text",
          }),
        });

        if (!httpResponse.ok && transientStatus(httpResponse.status)) {
          const transientError = new Error(`HTTP ${httpResponse.status}`);
          transientError.status = httpResponse.status;
          throw transientError;
        }
        return httpResponse;
      },
      {
        label: "Tavily",
        retryCount,
        shouldRetry: (error) =>
          transientStatus(error.status) || RETRYABLE_ERROR_NAMES.has(error.name),
      },
    );

    if (!response.ok) {
      logger.warn("Search", `Tavily HTTP ${response.status}`);
      throw Object.assign(new Error("Tavily search failed"), { status: response.status });
    }

    const payload = await response.json();
    if (!Array.isArray(payload.results)) {
      throw Object.assign(new Error("Tavily returned invalid search results"), {
        code: "TAVILY_INVALID_RESPONSE",
      });
    }

    return payload.results.slice(0, maxResults).map((result) => ({
      title: result?.title,
      url: result?.url,
      snippet: result?.content,
      content: result?.raw_content,
      provider: "tavily",
    }));
  } catch (error) {
    error.provider = "tavily";
    if (!process.env.TAVILY_API_KEY) {
      error.code = "TAVILY_AUTH_FAILED";
    }
    if (error instanceof SyntaxError) {
      error.code = "TAVILY_INVALID_RESPONSE";
    }
    throw error;
  }
}

module.exports = { search };
