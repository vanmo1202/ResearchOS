/**
 * Giai đoạn 2 (Collecting): Chuẩn bị danh sách truy vấn tìm kiếm theo thứ tự ưu tiên
 * (ưu tiên câu hỏi thiếu bằng chứng ở vòng search_more, sau đó đảm bảo mỗi câu hỏi có ít nhất
 * một truy vấn chính trước khi dùng các truy vấn mở rộng), rồi gọi provider thu thập nguồn.
 *
 * @param {object} researchContext Ngữ cảnh của stage collecting.
 * @returns {Promise<{sources: Array<object>, warnings: Array<object>, existingSourceCount: number}>}
 */
module.exports = async function runCollectingStage(researchContext) {
  const previousEvaluation = researchContext.previousEvaluation;
  const isSearchMoreRound = previousEvaluation?.action === "search_more";

  // Bước 1: Xác định các khoảng trống (gaps) từ vòng đánh giá trước nếu độ phủ chưa đủ.
  const gaps =
    previousEvaluation?.coverage !== "sufficient" ? previousEvaluation?.gaps || [] : [];
  const gapQuestionIds = new Set(gaps.map((gap) => gap.questionId));
  const missingQuestions = researchContext.plan.researchQuestions.filter((question) =>
    gapQuestionIds.has(question.id),
  );

  // Khi đang bổ sung cho các câu hỏi thiếu bằng chứng, không tiêu tốn suất nguồn vào phần đã đủ.
  const targetQuestions =
    isSearchMoreRound && missingQuestions.length > 0
      ? missingQuestions
      : researchContext.plan.researchQuestions;
  const targetQuestionIds = new Set(targetQuestions.map((question) => question.id));

  // Bước 2: Đảm bảo mỗi câu hỏi mục tiêu có truy vấn chính đầu tiên trước khi chạy các biến thể phụ.
  const queryVariants = researchContext.plan.searchQueries.filter((item) =>
    targetQuestionIds.has(item.questionId),
  );
  const firstQueryPerQuestion = targetQuestions.map((question) => {
    const matchedVariant = queryVariants.find((item) => item.questionId === question.id);
    if (matchedVariant?.query) {
      return matchedVariant.query;
    }
    return `${researchContext.input.topic} ${question.question}`;
  });

  // Bước 3: Gộp truy vấn bổ sung, truy vấn chính của từng câu hỏi và các biến thể (loại bỏ trùng lặp).
  const targetedQueries = isSearchMoreRound
    ? previousEvaluation.additional_queries
    : gaps.map((gap) => `${researchContext.input.topic} ${gap.question}`);

  const orderedUniqueQueries = [
    ...new Set([
      ...targetedQueries,
      ...firstQueryPerQuestion,
      ...queryVariants.map((item) => item.query),
    ]),
  ];

  return researchContext.provider.collect(
    researchContext,
    orderedUniqueQueries,
    researchContext.sources,
  );
};
