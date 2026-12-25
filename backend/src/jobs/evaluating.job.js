const { budgetFor } = require("../services/research-budget.service");
const evaluationValidator = require("../validators/evaluation.validator");

const MAX_SEARCH_MORE_ROUNDS = 2;
const MIN_CORROBORATING_SOURCES = 2;
const SEARCH_MORE_LLM_RESERVE = 8;
const MAX_ADDITIONAL_QUERIES = 4;

/**
 * Xác định mức độ bao phủ bằng chứng (coverage) của run dựa trên bằng chứng, mâu thuẫn và khoảng trống.
 *
 * @param {Array<object>} evidence Danh sách bằng chứng đã trích xuất.
 * @param {boolean} hasConflictingEvidence Có tồn tại bằng chứng mâu thuẫn hay không.
 * @param {Array<object>} gaps Danh sách câu hỏi/khía cạnh còn thiếu bằng chứng.
 * @returns {"unavailable"|"conflicting"|"insufficient"|"sufficient"}
 */
function determineCoverageStatus(evidence, hasConflictingEvidence, gaps) {
  if (evidence.length === 0) {
    return "unavailable";
  }
  if (hasConflictingEvidence) {
    return "conflicting";
  }
  if (gaps.length > 0) {
    return "insufficient";
  }
  return "sufficient";
}

/**
 * Chọn hành động tiếp theo cho pipeline dựa trên độ phủ bằng chứng và khả năng tìm thêm nguồn.
 *
 * @param {string} coverage Mức độ bao phủ bằng chứng.
 * @param {boolean} canSearchMore Có đủ điều kiện ngân sách & cấu hình để chạy vòng search_more không.
 * @returns {"compose_report"|"search_more"|"finish_with_gaps"}
 */
function determineNextAction(coverage, canSearchMore) {
  if (coverage === "sufficient") {
    return "compose_report";
  }
  if (canSearchMore) {
    return "search_more";
  }
  return "finish_with_gaps";
}

/**
 * Giai đoạn 4 (Evaluating): Đánh giá độ phủ bằng chứng đối với từng câu hỏi nghiên cứu
 * và quyết định chuyển sang soạn báo cáo, quay lại thu thập bổ sung (search_more) hay kết thúc có khoảng trống.
 *
 * @param {object} researchContext Ngữ cảnh của stage evaluating.
 * @returns {Promise<object>} Kết quả đánh giá đã qua bộ kiểm tra evaluation.validator.
 */
module.exports = async function runEvaluatingStage(researchContext) {
  const evidence = researchContext.analysis
    ? JSON.parse(researchContext.analysis.evidence_json)
    : [];

  // Bước 1: Tìm các câu hỏi nghiên cứu chưa có bất kỳ mục bằng chứng nào.
  const gaps = researchContext.plan.researchQuestions
    .filter((question) => !evidence.some((item) => item.questionId === question.id))
    .map((question) => ({ questionId: question.id, question: question.question }));

  // Nếu có bằng chứng nhưng toàn bộ chỉ đến từ 1 nguồn duy nhất, bổ sung gap yêu cầu nguồn đối chiếu độc lập.
  const distinctCitedSourceIds = new Set(evidence.map((item) => item.sourceVersionId));
  if (evidence.length > 0 && distinctCitedSourceIds.size < MIN_CORROBORATING_SOURCES) {
    gaps.push({
      questionId: "corroboration",
      question: "Cần nguồn bổ sung để đối chiếu độc lập các phát hiện.",
    });
  }

  // Bước 2: Đánh giá độ phủ và kiểm tra điều kiện kích hoạt vòng tìm kiếm bổ sung (search_more).
  const hasConflictingEvidence = evidence.some((item) => item.conflicting);
  const coverage = determineCoverageStatus(evidence, hasConflictingEvidence, gaps);

  const budget = budgetFor(researchContext.input);
  const savedSourceCount = (researchContext.savedSources || researchContext.sources).length;
  const canSearchMore =
    coverage !== "sufficient" &&
    researchContext.input.searchMore &&
    researchContext.run.current_round < MAX_SEARCH_MORE_ROUNDS &&
    savedSourceCount < researchContext.input.numberOfSources &&
    researchContext.run.search_calls < budget.searchCalls &&
    researchContext.run.llm_calls < budget.llmCalls - SEARCH_MORE_LLM_RESERVE;

  // Bước 3: Lập lý do giải trình và danh sách truy vấn bổ sung (nếu cần search_more).
  let reason = "Evidence or budget insufficient; report must disclose gaps.";
  if (coverage === "sufficient") {
    reason = "Every research question has traceable evidence.";
  } else if (canSearchMore) {
    reason = "Additional evidence required.";
  } else if (savedSourceCount >= researchContext.input.numberOfSources) {
    reason = "Saved source limit reached before sufficient evidence was available.";
  }

  let additionalQueries = [];
  if (canSearchMore) {
    const queryTargets = gaps.length > 0 ? gaps : researchContext.plan.researchQuestions;
    const nextRoundNumber = researchContext.run.current_round + 1;
    additionalQueries = queryTargets
      .slice(0, MAX_ADDITIONAL_QUERIES)
      .map(
        (target) =>
          `${researchContext.input.topic} ${target.question} evidence research round ${nextRoundNumber}`,
      );
  }

  return evaluationValidator.validate({
    coverage,
    action: determineNextAction(coverage, canSearchMore),
    gaps,
    additional_queries: additionalQueries,
    reason,
  });
};
