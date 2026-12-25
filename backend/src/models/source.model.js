/**
 * Model truy cập bảng `sources` (dùng cho luồng nghiên cứu legacy Workflow 2 và RAG legacy).
 *
 * Chính sách hiển thị:
 * - Chỉ trả về bản dịch tiếng Việt (`displayTitle`, `displaySnippet`, `displayContent`)
 *   khi `translation_status` là `complete`, `partial` hoặc `not_required`.
 */

const { randomUUID } = require("node:crypto");
const database = require("../config/database");

const DISPLAYABLE_TRANSLATION_STATUSES = ["complete", "partial", "not_required"];

/**
 * Chuyển một dòng kết quả SQL từ bảng `sources` sang đối tượng camelCase chuẩn của service.
 */
function mapSourceRow(row) {
  const canDisplayVietnamese = DISPLAYABLE_TRANSLATION_STATUSES.includes(row.translation_status);
  return {
    id: row.id,
    query: row.query,
    title: row.title,
    url: row.url,
    normalizedUrl: row.normalized_url,
    snippet: row.snippet,
    content: row.content,
    titleVi: row.title_vi ?? null,
    snippetVi: row.snippet_vi ?? null,
    contentVi: row.content_vi ?? null,
    sourceLanguage: row.source_language || "unknown",
    translationStatus: row.translation_status || "pending",
    translationHash: row.translation_hash || null,
    displayTitle: canDisplayVietnamese ? row.title_vi : null,
    displaySnippet: canDisplayVietnamese ? row.snippet_vi : null,
    displayContent: canDisplayVietnamese ? row.content_vi : null,
    provider: row.provider,
    collectedAt: row.collected_at,
  };
}

/**
 * Lấy danh sách nguồn của một yêu cầu nghiên cứu theo thứ tự thu thập.
 */
async function getSourcesByRequestId(requestId) {
  const rows = await database.all(
    "SELECT * FROM sources WHERE request_id = $1 ORDER BY legacy_position",
    [requestId],
  );
  return rows.map(mapSourceRow);
}

/**
 * Lưu hoặc cập nhật danh sách nguồn (UPSERT theo cặp `request_id, normalized_url` để giữ ID ổn định)
 * và cập nhật trạng thái của yêu cầu nghiên cứu trong cùng một transaction.
 */
async function createSources(requestId, sources, status = "collected") {
  await database.transaction(async (tx) => {
    for (const source of sources) {
      await tx.run(
        `INSERT INTO sources
           (id, request_id, query, title, url, normalized_url, snippet, content,
            provider, collected_at, title_vi, snippet_vi, content_vi,
            source_language, translation_status, translation_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT (request_id, normalized_url) DO UPDATE SET
           query = excluded.query,
           title = excluded.title,
           url = excluded.url,
           snippet = excluded.snippet,
           content = excluded.content,
           provider = excluded.provider,
           collected_at = excluded.collected_at,
           title_vi = excluded.title_vi,
           snippet_vi = excluded.snippet_vi,
           content_vi = excluded.content_vi,
           source_language = excluded.source_language,
           translation_status = excluded.translation_status,
           translation_hash = excluded.translation_hash`,
        [
          randomUUID(),
          requestId,
          source.query,
          source.title,
          source.url,
          source.normalizedUrl,
          source.snippet,
          source.content,
          source.provider,
          source.collectedAt,
          source.titleVi ?? null,
          source.snippetVi ?? null,
          source.contentVi ?? null,
          source.sourceLanguage || "unknown",
          source.translationStatus || "pending",
          source.translationHash || null,
        ],
      );
    }

    await tx.run("UPDATE requests SET status = $1, updated_at = $2 WHERE id = $3", [
      status,
      new Date().toISOString(),
      requestId,
    ]);
  });

  return getSourcesByRequestId(requestId);
}

/**
 * Lưu một nguồn đơn lẻ cho yêu cầu nghiên cứu.
 */
async function createSource(requestId, source) {
  return createSources(requestId, [source]);
}

/**
 * Xóa toàn bộ nguồn legacy của một yêu cầu nghiên cứu.
 */
async function deleteSourcesByRequestId(requestId) {
  return database.run("DELETE FROM sources WHERE request_id = $1", [requestId]);
}

module.exports = { createSource, createSources, getSourcesByRequestId, deleteSourcesByRequestId };
