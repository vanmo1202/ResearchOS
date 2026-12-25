const { invalid } = require("./run.validator");

const MAX_ADDITIONAL_QUERIES = 4;
const MAX_QUERY_LENGTH = 6000;

// Lược đồ đóng (không cho phép trường thừa) dùng cho kết quả giai đoạn Evaluating và vòng lặp n8n.
const schema = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["coverage", "action", "gaps", "additional_queries", "reason"],
  properties: {
    coverage: {
      enum: ["sufficient", "insufficient", "conflicting", "unavailable"],
    },
    action: {
      enum: ["compose_report", "search_more", "finish_with_gaps"],
    },
    gaps: { type: "array" },
    additional_queries: {
      type: "array",
      maxItems: MAX_ADDITIONAL_QUERIES,
      items: { type: "string" },
    },
    reason: { type: "string" },
  },
});

/**
 * Kiểm tra cấu trúc và tính nhất quán nghiệp vụ của kết quả đánh giá độ phủ bằng chứng (stage evaluating):
 * - coverage="sufficient" phải đi cùng action="compose_report" (và ngược lại).
 * - action="search_more" bắt buộc phải có ít nhất 1 truy vấn bổ sung.
 *
 * @param {object} value Đối tượng kết quả đánh giá cần kiểm tra.
 * @returns {object} Đối tượng hợp lệ sau khi xác thực.
 */
function validate(value) {
  const hasExactRequiredKeys =
    Boolean(value) &&
    Object.keys(value).length === schema.required.length &&
    schema.required.every((fieldName) => fieldName in value);

  if (!hasExactRequiredKeys) {
    throw invalid("Invalid coverage evaluator output");
  }

  const isCoverageValid = schema.properties.coverage.enum.includes(value.coverage);
  const isActionValid = schema.properties.action.enum.includes(value.action);
  const areGapsValid =
    Array.isArray(value.gaps) &&
    value.gaps.every(
      (gap) => gap && typeof gap.question === "string" && typeof gap.questionId === "string",
    );
  const areQueriesValid =
    Array.isArray(value.additional_queries) &&
    value.additional_queries.length <= MAX_ADDITIONAL_QUERIES &&
    value.additional_queries.every(
      (query) => typeof query === "string" && Boolean(query.trim()) && query.length <= MAX_QUERY_LENGTH,
    );
  const isReasonValid = typeof value.reason === "string" && Boolean(value.reason.trim());

  if (!isCoverageValid || !isActionValid || !areGapsValid || !areQueriesValid || !isReasonValid) {
    throw invalid("Invalid coverage evaluator output");
  }

  const isSufficientMismatch =
    (value.coverage === "sufficient") !== (value.action === "compose_report");
  const isSearchMoreWithoutQueries =
    value.action === "search_more" && value.additional_queries.length === 0;

  if (isSufficientMismatch || isSearchMoreWithoutQueries) {
    throw invalid("Inconsistent coverage action");
  }

  return value;
}

module.exports = { schema, validate };
