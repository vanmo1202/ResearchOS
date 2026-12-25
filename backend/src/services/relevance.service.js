const sourceRelevance = require("./source-relevance.service");

const BASE_MATCH_WEIGHT = 0.8;
const ADJACENT_PHRASE_BONUS = 0.2;
const TOPIC_SCORE_WEIGHT = 0.3;
const QUESTION_SCORE_WEIGHT = 0.7;
const MIN_DIRECT_QUESTION_HITS = 2;

/**
 * Chấm điểm mức độ liên quan (từ 0 đến 1) giữa một đoạn văn bản (chunk) và chuỗi truy vấn.
 *
 * @param {string} query Truy vấn hoặc chủ đề.
 * @param {string} content Nội dung đoạn văn bản.
 * @returns {number} Điểm liên quan trong đoạn [0, 1].
 */
function scoreChunk(query, content) {
  const queryProfile = sourceRelevance.profile({ topic: query });
  const matchResult = sourceRelevance.match(content, queryProfile);
  if (!matchResult.relevant) {
    return 0;
  }

  const normalizedContent = sourceRelevance.canonical(content);
  const hasAdjacentPhrase = queryProfile.core.some(
    (word, index) =>
      index + 1 < queryProfile.core.length &&
      ` ${normalizedContent} `.includes(` ${word} ${queryProfile.core[index + 1]} `),
  );

  const phraseBonus = hasAdjacentPhrase ? ADJACENT_PHRASE_BONUS : 0;
  return Math.min(1, matchResult.score * BASE_MATCH_WEIGHT + phraseBonus);
}

/**
 * Chấm điểm và sắp xếp danh sách chunks giảm dần theo độ liên quan với truy vấn.
 */
function rankChunks(query, chunks) {
  return chunks
    .map((chunk) => ({
      ...chunk,
      relevanceScore: Number(scoreChunk(query, chunk.content).toFixed(4)),
    }))
    .sort((left, right) => right.relevanceScore - left.relevanceScore);
}

/**
 * Xếp hạng các đoạn văn bản cho một câu hỏi nghiên cứu cụ thể (sau khi nguồn đã qua lọc chủ đề).
 * Ưu tiên từ khóa đặc trưng của câu hỏi (trọng số 0.7) hơn từ khóa lặp lại của chủ đề chung (0.3)
 * để các đoạn nói đúng cơ chế, ví dụ hoặc ứng dụng nổi lên trên.
 *
 * @param {string} topic Chủ đề nghiên cứu chung.
 * @param {string} question Câu hỏi nghiên cứu cụ thể (có thể kèm truy vấn).
 * @param {Array<object>} chunks Danh sách chunks ứng viên.
 * @returns {Array<object>} Danh sách chunks có điểm > 0, sắp xếp giảm dần.
 */
function rankQuestionChunks(topic, question, chunks) {
  const topicWords = sourceRelevance.words(topic);
  const questionOnlyTerms = [
    ...new Set(sourceRelevance.words(question).filter((term) => !topicWords.includes(term))),
  ];

  return chunks
    .map((chunk) => {
      const topicScore = scoreChunk(topic, chunk.content);
      const chunkWordSet = new Set(sourceRelevance.words(chunk.content));
      const matchedQuestionTermCount = questionOnlyTerms.filter((term) =>
        chunkWordSet.has(term),
      ).length;

      const questionScore =
        questionOnlyTerms.length > 0 ? matchedQuestionTermCount / questionOnlyTerms.length : topicScore;

      const qualifies = topicScore > 0 || matchedQuestionTermCount >= MIN_DIRECT_QUESTION_HITS;
      const combinedScore = qualifies
        ? topicScore * TOPIC_SCORE_WEIGHT + questionScore * QUESTION_SCORE_WEIGHT
        : 0;

      return {
        ...chunk,
        relevanceScore: Number(combinedScore.toFixed(4)),
      };
    })
    .filter((chunk) => chunk.relevanceScore > 0)
    .sort((left, right) => right.relevanceScore - left.relevanceScore);
}

module.exports = { scoreChunk, rankChunks, rankQuestionChunks };
