/**
 * Bảng hạn mức cứng (hard budget) cho từng lượt chạy nghiên cứu 6 giai đoạn theo độ dài đầu ra
 * (`short`, `medium`, `long`).
 *
 * Ghi chú:
 * - Giới hạn bao gồm cả request thất bại lẫn các lần thử lại thủ công (retry).
 * - Dùng cho cả worker thực thi và chính sách retry.
 */

const BUDGET_PROFILES = {
  short: {
    searchCalls: 5,
    llmCalls: 16,
    chunksPerQuestion: 3,
    evidencePerQuestion: 3,
    claimsPerQuestion: 4,
    maxOutputTokens: 2048,
    targetWords: [400, 700],
  },
  medium: {
    searchCalls: 6,
    llmCalls: 24,
    chunksPerQuestion: 5,
    evidencePerQuestion: 6,
    claimsPerQuestion: 8,
    maxOutputTokens: 4096,
    targetWords: [1200, 2000],
  },
  long: {
    searchCalls: 8,
    llmCalls: 36,
    chunksPerQuestion: 7,
    evidencePerQuestion: 10,
    claimsPerQuestion: 12,
    maxOutputTokens: 8192,
    targetWords: [2500, 4000],
  },
};

/**
 * Trả về cấu hình ngân sách tương ứng với `outputLength` của nghiên cứu (mặc định `medium`).
 *
 * @param {{ outputLength?: string }} input - Snapshot đầu vào của lượt chạy.
 * @returns {object} Hồ sơ hạn mức tìm kiếm, gọi LLM và kích thước báo cáo.
 */
function budgetFor(input = {}) {
  return BUDGET_PROFILES[input.outputLength] || BUDGET_PROFILES.medium;
}

module.exports = { budgetFor };
