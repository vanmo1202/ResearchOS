/**
 * Giai đoạn 1 (Planning): Từ snapshot đề bài trong ngữ cảnh, gọi provider lập kế hoạch
 * gồm danh sách câu hỏi nghiên cứu và truy vấn tìm kiếm ban đầu để runner lưu lại.
 *
 * @param {object} researchContext Ngữ cảnh của stage planning.
 * @returns {Promise<{plan: object}>} Kế hoạch nghiên cứu đã chuẩn hóa.
 */
module.exports = async function runPlanningStage(researchContext) {
  const plan = await researchContext.provider.plan(researchContext);
  return { plan };
};
