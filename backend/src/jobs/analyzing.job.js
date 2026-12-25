const sourceQuality = require("../services/source-quality.service");

/**
 * Giai đoạn 3 (Analyzing): Trích xuất bằng chứng từ các đoạn văn bản (chunks) của run,
 * giữ lại bằng chứng hợp lệ từ vòng phân tích trước (nếu câu hỏi không đổi) và gộp chống trùng lặp.
 *
 * @param {object} researchContext Ngữ cảnh của stage analyzing.
 * @returns {Promise<{evidence: Array<object>, warnings: Array<object>, sourceSnapshotHash: string}>}
 */
module.exports = async function runAnalyzingStage(researchContext) {
  // Bước 1: Gọi provider trích xuất bằng chứng mới cho toàn bộ câu hỏi trong kế hoạch.
  const extractResult = await researchContext.provider.extract(
    researchContext,
    researchContext.plan.researchQuestions,
    researchContext.chunks,
  );

  // Bước 2: Giữ lại bằng chứng đã xác thực từ vòng trước nếu câu hỏi giữ nguyên nội dung
  // và bằng chứng vẫn truy ngược được về nguồn hợp lệ (tránh mất dữ liệu khi provider lỗi tạm thời).
  const previousEvidence = researchContext.analysis
    ? JSON.parse(researchContext.analysis.evidence_json)
    : [];

  const retainedEvidence = previousEvidence.filter((evidenceItem) => {
    const matchesCurrentQuestion = researchContext.plan.researchQuestions.some(
      (question) =>
        question.id === evidenceItem.questionId &&
        question.question === evidenceItem.researchQuestion,
    );
    return matchesCurrentQuestion && sourceQuality.traceable(evidenceItem, researchContext);
  });

  // Bước 3: Gộp bằng chứng cũ và mới theo khóa (questionId, sourceVersionId, originalQuote).
  // Hai chunk chồng lấn có thể trích ra cùng đoạn nguyên văn; luôn giữ ID đã kiểm định và cờ mâu thuẫn.
  const mergedEvidenceByKey = new Map();
  for (const evidenceItem of [...retainedEvidence, ...extractResult.evidence]) {
    const dedupeKey = JSON.stringify([
      evidenceItem.questionId,
      evidenceItem.sourceVersionId,
      evidenceItem.originalQuote,
    ]);
    const existingItem = mergedEvidenceByKey.get(dedupeKey);
    if (!existingItem) {
      mergedEvidenceByKey.set(dedupeKey, evidenceItem);
    } else if (evidenceItem.conflicting && !existingItem.conflicting) {
      mergedEvidenceByKey.set(dedupeKey, { ...existingItem, conflicting: true });
    }
  }

  // Bước 4: Tạo mã băm tập nguồn hiện tại để đánh dấu phiên bản dữ liệu của analysis_versions.
  const sortedSourcePairs = researchContext.sources
    .map((source) => [source.id, source.content_hash])
    .sort();
  const sourceSnapshotHash = researchContext.provider.hash(JSON.stringify(sortedSourcePairs));

  return {
    ...extractResult,
    evidence: [...mergedEvidenceByKey.values()],
    sourceSnapshotHash,
  };
};
