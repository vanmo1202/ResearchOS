const { createHash } = require("node:crypto");

const MIN_CHUNK_SIZE = 100;
const BOUNDARY_MIN_RATIO = 0.55;
const TRUSTED_TRANSLATION_STATUSES = new Set(["complete", "partial", "not_required"]);
const PARTIAL_TRANSLATION_NOTICE_PATTERN =
  /Một phần nội dung chưa thể dịch\. Vui lòng thử lại sau\./g;

/**
 * Cắt văn bản dài thành các đoạn (chunks) có độ dài giới hạn và phần chồng lấn (overlap),
 * ưu tiên ngắt tại dấu chấm câu hoặc khoảng trắng để không cắt đứt giữa từ.
 *
 * @param {string} content Nội dung văn bản gốc.
 * @param {number} [chunkSize] Độ dài tối đa mỗi đoạn (mặc định 1200 ký tự).
 * @param {number} [overlapSize] Độ dài phần chồng lấn giữa hai đoạn liên tiếp (mặc định 200).
 * @param {number} [maxChunks] Số đoạn tối đa trên mỗi nguồn (mặc định 30).
 * @returns {string[]} Danh sách đoạn văn bản đã cắt.
 */
function splitContent(
  content,
  chunkSize = Number(process.env.RAG_CHUNK_SIZE || 1200),
  overlapSize = Number(process.env.RAG_CHUNK_OVERLAP || 200),
  maxChunks = Number(process.env.RAG_MAX_CHUNKS_PER_SOURCE || 30),
) {
  const normalizedText = String(content || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalizedText) {
    return [];
  }

  const safeChunkSize = Math.max(MIN_CHUNK_SIZE, chunkSize);
  const safeOverlap = Math.max(0, Math.min(overlapSize, safeChunkSize - 1));
  const chunks = [];
  let startOffset = 0;

  while (startOffset < normalizedText.length && chunks.length < maxChunks) {
    let endOffset = Math.min(startOffset + safeChunkSize, normalizedText.length);

    if (endOffset < normalizedText.length) {
      const sentenceBoundary = normalizedText.lastIndexOf(". ", endOffset);
      const wordBoundary = normalizedText.lastIndexOf(" ", endOffset);
      const preferredBoundary = Math.max(sentenceBoundary, wordBoundary);

      if (preferredBoundary > startOffset + Math.floor(safeChunkSize * BOUNDARY_MIN_RATIO)) {
        endOffset = preferredBoundary + 1;
      }
    }

    const chunkText = normalizedText.slice(startOffset, endOffset).trim();
    if (chunkText) {
      chunks.push(chunkText);
    }
    if (endOffset >= normalizedText.length) {
      break;
    }

    startOffset = Math.max(startOffset + 1, endOffset - safeOverlap);
  }

  return chunks;
}

/**
 * Chọn phần nội dung tiếng Việt đáng tin cậy từ một nguồn tài liệu và cắt thành mảng chunks có ID băm tất định.
 *
 * @param {string} requestId Mã yêu cầu nghiên cứu.
 * @param {object} source Đối tượng nguồn tài liệu.
 * @returns {Array<object>} Mảng bản ghi chunk chuẩn bị lưu vào database.
 */
function createChunks(requestId, source) {
  let selectedContent = "";
  if (source.sourceLanguage === "vi") {
    selectedContent = source.contentVi || source.content || "";
  } else if (TRUSTED_TRANSLATION_STATUSES.has(source.translationStatus)) {
    selectedContent = source.contentVi || "";
  }

  const cleanedContent = String(selectedContent).replace(PARTIAL_TRANSLATION_NOTICE_PATTERN, "");

  return splitContent(cleanedContent).map((chunkText, chunkIndex) => ({
    id: createHash("sha256")
      .update(JSON.stringify([requestId, source.id, chunkIndex, chunkText]))
      .digest("hex"),
    requestId,
    sourceId: source.id,
    chunkIndex,
    content: chunkText,
    charCount: chunkText.length,
  }));
}

module.exports = { splitContent, createChunks };
