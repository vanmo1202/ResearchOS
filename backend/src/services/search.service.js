const { createHash } = require("node:crypto");
const tavilyProvider = require("./providers/tavily.provider");

const DEFAULT_MAX_RESULTS = 5;
const MAX_ALLOWED_RESULTS = 20;

/**
 * Tìm kiếm web cho một truy vấn:
 * - Khi MOCK_SEARCH=true: trả về tối đa 2 nguồn mô phỏng có sẵn nội dung để phục vụ kiểm thử offline.
 * - Khi MOCK_SEARCH=false: gọi Tavily API để tìm kiếm tài liệu thực tế trên Internet.
 *
 * @param {string} query Chuỗi truy vấn tìm kiếm.
 * @param {object} [options={}] Tùy chọn maxResults, retryCount, timeoutMs, signal.
 * @returns {Promise<Array<object>>} Danh sách kết quả tìm kiếm đã chuẩn hóa.
 */
async function searchWeb(query, options = {}) {
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("Search query must not be empty");
  }

  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_ALLOWED_RESULTS) {
    throw new Error("maxResults must be between 1 and 20");
  }

  const mockSearchMode = (process.env.MOCK_SEARCH || "true").trim().toLowerCase();

  if (mockSearchMode === "true") {
    const queryHashPrefix = createHash("sha256").update(query).digest("hex").slice(0, 16);
    // Tạo tối đa 2 nguồn mô phỏng mỗi truy vấn để kiểm thử đủ luồng mà không cần tải web thật.
    return Array.from({ length: Math.min(maxResults, 2) }, (_, index) => ({
      title: `Nguồn mô phỏng ${index + 1}: ${query}`,
      url: `https://example.com/mock/${queryHashPrefix}/${index + 1}`,
      snippet: `Kết quả tìm kiếm mô phỏng cho ${query}`,
      content: `DỮ LIỆU MÔ PHỎNG: Bài viết mẫu cho truy vấn ${query}. Nguồn ${index + 1}. Nội dung được tạo để kiểm thử, không phải bằng chứng nghiên cứu thực tế.`,
      provider: "mock",
    }));
  }

  if (mockSearchMode !== "false") {
    throw new Error("MOCK_SEARCH must be true or false");
  }
  if ((process.env.SEARCH_PROVIDER || "tavily") !== "tavily") {
    throw new Error("Unsupported SEARCH_PROVIDER");
  }

  return tavilyProvider.search(query, { ...options, maxResults });
}

module.exports = { searchWeb };
