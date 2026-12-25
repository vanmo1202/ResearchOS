/**
 * Chính sách quyết định có được phép thử lại (retry) một lượt nghiên cứu hay không
 * và nên bắt đầu lại từ giai đoạn nào (`collecting`, `analyzing`, `composing`, `verifying`).
 *
 * Nguyên tắc quan trọng:
 * - Retry KHÔNG bao giờ đặt lại bộ đếm ngân sách (`search_calls`, `llm_calls`).
 * - Nếu lượt chạy dừng do lỗi thiếu bằng chứng hợp lệ và các nguồn hiện có không đủ điều kiện:
 *   chỉ cho phép quay lại `collecting` nếu vẫn còn chỗ chứa nguồn và còn ngân sách tìm kiếm.
 */

const { budgetFor } = require("./research-budget.service");

const DEFAULT_NUMBER_OF_SOURCES = 12;

const EVIDENCE_FAILURE_PATTERN =
  /^(?:NO_VERIFIABLE_EVIDENCE|NO_REPORT_CITATIONS|INVALID_EVIDENCE_PROVENANCE)$/;
const COVERAGE_GAP_PATTERN =
  /REPORT_QUESTION_COVERAGE_GAP|INSUFFICIENT_EVIDENCE|REPORT_COMPOSED_WITH_GAPS/;
const COMPOSING_FAILURE_PATTERN =
  /REPORT_CLAIM_UNSUPPORTED|UNREGISTERED_REPORT_CONTENT|CITATION_STRUCTURE_INVALID|INVALID_REPORT_CLAIMS/;

/**
 * Xác định giai đoạn cần chạy lại và lý do tương ứng cho một lượt chạy đã dừng (`failed` / `partial`).
 *
 * @param {object} run - Bản ghi `research_runs`.
 * @param {{ sourceCount?: number, coverage?: string, hasUsableSources?: boolean }} context - Ngữ cảnh nguồn và độ phủ.
 * @returns {{ allowed: boolean, stage: string|null, reason: string }}
 */
function retryPolicy(run, { sourceCount = 0, coverage, hasUsableSources } = {}) {
  const input = JSON.parse(run.input_snapshot_json || "{}");
  const budget = budgetFor(input);
  const errorCode = run.error_code || "";
  const sourceLimit = input.numberOfSources || DEFAULT_NUMBER_OF_SOURCES;

  // Chỉ cho phép retry các lượt đã dừng ở trạng thái failed hoặc partial
  if (run.status !== "failed" && run.status !== "partial") {
    return { allowed: false, stage: null, reason: "Run is not stopped." };
  }

  // Nếu đã hết ngân sách LLM thì bắt buộc tạo lượt chạy mới
  if (errorCode === "BUDGET_EXHAUSTED" || run.llm_calls >= budget.llmCalls) {
    return {
      allowed: false,
      stage: null,
      reason: "Ngân sách run đã hết. Hãy tạo lượt nghiên cứu mới; retry không đặt lại ngân sách.",
    };
  }

  const canCollectMoreSources = run.search_calls < budget.searchCalls && sourceCount < sourceLimit;
  let targetStage = run.current_stage || "verifying";

  if (EVIDENCE_FAILURE_PATTERN.test(errorCode)) {
    if (hasUsableSources === false && !canCollectMoreSources) {
      const isSourceCapFull = sourceCount >= sourceLimit;
      const reason = isSourceCapFull
        ? "Nguồn đã lưu không có nội dung đủ điều kiện và đã chiếm hết số chỗ của lượt chạy. Hãy tạo lượt nghiên cứu mới để tìm nguồn khác."
        : "Nguồn đã lưu không có nội dung đủ điều kiện và ngân sách tìm kiếm đã hết. Hãy tạo lượt nghiên cứu mới.";
      return { allowed: false, stage: null, reason };
    }
    targetStage = canCollectMoreSources ? "collecting" : "analyzing";
  } else if (COVERAGE_GAP_PATTERN.test(errorCode)) {
    if (coverage === "sufficient") {
      targetStage = "composing";
    } else if (canCollectMoreSources) {
      targetStage = "collecting";
    } else {
      targetStage = "analyzing";
    }
  } else if (COMPOSING_FAILURE_PATTERN.test(errorCode)) {
    targetStage = "composing";
  }

  if (targetStage === "collecting" && run.search_calls >= budget.searchCalls) {
    return {
      allowed: false,
      stage: null,
      reason: "Ngân sách tìm kiếm đã hết; tạo lượt nghiên cứu mới để bổ sung nguồn.",
    };
  }

  return {
    allowed: true,
    stage: targetStage,
    reason: `Chạy lại từ ${targetStage}; giữ nguồn, bằng chứng và bộ đếm ngân sách. Lỗi cấu hình cần được sửa trước khi thử lại.`,
  };
}

/**
 * Kiểm tra xem có cần đọc nội dung nguồn từ DB để đánh giá khả năng phân tích trước khi retry hay không.
 */
function needsSourceCheck(run) {
  const isStoppedRun = run.status === "failed" || run.status === "partial";
  return isStoppedRun && EVIDENCE_FAILURE_PATTERN.test(run.error_code || "");
}

module.exports = { retryPolicy, needsSourceCheck };
