/**
 * Quản lý bộ nhớ dài hạn (Agent Memory) cho không gian tri thức và AI Research Chat.
 *
 * Nguyên tắc bảo mật và chất lượng:
 * - Chỉ lưu ứng viên trích xuất nguyên văn (extractive quote) từ nguồn đã kiểm chứng.
 * - Không bao giờ tự động lưu thông tin nhạy cảm (API key, mật khẩu, private key, thẻ thanh toán...).
 * - Giữ nguyên cơ chế phê duyệt thủ công bởi chủ sở hữu (candidate → verified / rejected).
 * - Tự động đánh dấu "stale" nếu nguồn gốc thay đổi hoặc bị xóa.
 */

const { randomUUID } = require("node:crypto");
const { db, hash, now, check, match, normalize } = require("./common");
const { sourceHash } = require("./retrieval");
const { createChunks } = require("../services/chunk.service");
const sourceRelevance = require("../services/source-relevance.service");

const MAX_MEMORY_CANDIDATES_PER_TURN = 3;
const MAX_MEMORIES_PER_OWNER = 2000;
const MIN_MEMORY_QUOTE_CHARS = 20;
const MAX_MEMORY_QUOTE_CHARS = 1000;
const MIN_VALID_LINK_QUOTE_CHARS = 12;
const MAX_LIST_RESULTS = 60;
const MAX_MAINTENANCE_BATCH = 200;

// Mẫu phát hiện thông tin nhạy cảm không được phép lưu tự động vào bộ nhớ dài hạn
const SENSITIVE_DATA_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:AIza[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z]{20,}|tvly-[0-9A-Za-z_-]{12,}|ghp_[0-9A-Za-z]{20,}|xox[baprs]-[0-9A-Za-z-]{10,})\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  /\b(?:password|passwd|mat\s*khau|secret_key|api_key|access_token|private_key)\s*[:=]\s*\S{4,}/i,
  /\b(?:\d[ -]?){15,18}\d\b/,
];

/**
 * Kiểm tra đoạn văn bản có chứa thông tin nhạy cảm hay không để chặn lưu tự động vào bộ nhớ.
 *
 * @param {string} content - Nội dung trích dẫn ứng viên.
 * @returns {boolean} true nếu phát hiện mẫu dữ liệu nhạy cảm.
 */
function containsSensitiveData(content) {
  const value = String(content || "");
  return SENSITIVE_DATA_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Tra cứu lại bản ghi nguồn gốc của một liên kết bằng chứng bộ nhớ (PDF, web, evidence, source).
 *
 * @param {object} link - Bản ghi memory_evidence_links.
 * @param {string} ownerId - ID chủ sở hữu.
 * @param {object} connection - Kết nối DB hoặc transaction.
 * @returns {Promise<object|null>} Ngữ cảnh nguồn còn hiệu lực hoặc null nếu đã bị xóa/sai phiên bản.
 */
async function resolve(link, ownerId, connection = db) {
  // Nguồn web tạm đã lưu từ Auto Research Chat
  if (link.kind === "source" && String(link.source_id).startsWith("web:")) {
    return require("./auto-research").resolve(link, ownerId, connection);
  }

  // Nguồn tài liệu PDF của người dùng
  if (link.kind === "document") {
    const chunk = await connection.get(
      `SELECT c.*, d.sha256, d.filename
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE c.id = $1 AND d.owner_id = $2 AND d.status = 'ready' AND d.deleted_at IS NULL`,
      [link.reference_id, ownerId],
    );
    if (!chunk || chunk.document_id !== link.document_id || chunk.page !== link.page) {
      return null;
    }
    return {
      kind: "document",
      referenceId: chunk.id,
      documentId: chunk.document_id,
      page: chunk.page,
      title: chunk.filename,
      content: chunk.content,
      versionHash: hash(chunk.sha256 + chunk.content_hash),
    };
  }

  // Nguồn bằng chứng nghiên cứu (bảng evidence legacy)
  if (link.kind === "evidence") {
    const row = await connection.get(
      `SELECT e.*, s.title, s.url, s.content_vi, s.content, s.source_language, s.translation_status,
              r.topic, r.goal, r.scope
       FROM evidence e
       JOIN sources s ON s.id = e.source_id
       JOIN requests r ON r.id = e.request_id
       WHERE e.id = $1 AND s.id = $2 AND r.owner_id = $3`,
      [link.reference_id, link.source_id, ownerId],
    );
    if (!row) {
      return null;
    }

    const isRelevant = sourceRelevance.evaluateSource(row, {
      content: row.content,
      contentVi: row.content_vi,
      title: row.title,
    }).accepted;
    const chunkStillExists = createChunks(row.request_id, {
      id: row.source_id,
      content: row.content,
      contentVi: row.content_vi,
      sourceLanguage: row.source_language,
      translationStatus: row.translation_status,
    }).some((chunk) => chunk.id === row.chunk_id);

    if (!isRelevant || !chunkStillExists) {
      return null;
    }

    return {
      kind: "evidence",
      referenceId: row.id,
      sourceId: row.source_id,
      content: row.evidence_text,
      title: row.title,
      url: row.url,
      versionHash: hash(
        row.evidence_text +
          sourceHash({
            contentVi: row.content_vi,
            content: row.content,
            url: row.url,
          }),
      ),
    };
  }

  // Nguồn web nghiên cứu (bảng sources legacy)
  const row = await connection.get(
    `SELECT s.*, r.topic, r.goal, r.scope
     FROM sources s
     JOIN requests r ON r.id = s.request_id
     WHERE s.id = $1 AND r.owner_id = $2`,
    [link.source_id, ownerId],
  );
  if (!row) {
    return null;
  }

  const source = {
    id: row.id,
    requestId: row.request_id,
    content: row.content,
    contentVi: row.content_vi,
    url: row.url,
    title: row.title_vi || row.title,
    sourceLanguage: row.source_language,
    translationStatus: row.translation_status,
  };
  if (!sourceRelevance.evaluateSource(row, source).accepted) {
    return null;
  }

  const matchedChunk = createChunks(source.requestId, source).find(
    (chunk) => chunk.id === link.reference_id,
  );
  if (!matchedChunk) {
    return null;
  }

  return {
    kind: "source",
    referenceId: matchedChunk.id,
    sourceId: source.id,
    content: matchedChunk.content,
    title: source.title,
    url: source.url,
    versionHash: sourceHash(source),
  };
}

/**
 * Kiểm tra tính toàn vẹn của một mục bộ nhớ so với nguồn gốc hiện hành.
 * Nếu nguồn gốc bị sửa/xóa hoặc không khớp hash, tự động chuyển trạng thái bộ nhớ sang 'stale'.
 *
 * @param {object} memoryRow - Bản ghi agent_memories.
 * @param {string} ownerId - ID chủ sở hữu.
 * @param {object} connection - Kết nối DB hoặc transaction.
 * @returns {Promise<object>} Bản ghi kèm danh sách links và cờ valid.
 */
async function validate(memoryRow, ownerId, connection = db) {
  const links = await connection.all("SELECT * FROM memory_evidence_links WHERE memory_id=$1", [
    memoryRow.id,
  ]);

  let isValid = links.length > 0 && memoryRow.content_hash === hash(normalize(memoryRow.content));
  for (const link of links) {
    const source = await resolve(link, ownerId, connection);
    link.title = source?.title || null;
    link.url = source?.url || null;

    const normalizedQuote = normalize(link.quote);
    const quoteMatches =
      source &&
      normalizedQuote.length >= MIN_VALID_LINK_QUOTE_CHARS &&
      normalize(memoryRow.content) === normalizedQuote &&
      source.versionHash === link.version_hash &&
      normalize(source.content).includes(normalizedQuote);

    if (!quoteMatches) {
      isValid = false;
    }
  }

  if (!isValid && memoryRow.status !== "stale" && memoryRow.status !== "rejected") {
    await connection.run("UPDATE agent_memories SET status='stale', updated_at=$1 WHERE id=$2", [
      now(),
      memoryRow.id,
    ]);
    memoryRow.status = "stale";
  }

  return { ...memoryRow, links, valid: isValid };
}

/**
 * Lấy một mục bộ nhớ đã được phê duyệt (verified) và còn hiệu lực cho nghiên cứu đang chọn.
 *
 * @param {string} id - ID mục bộ nhớ.
 * @param {string} ownerId - ID chủ sở hữu.
 * @param {string|null} requestId - ID nghiên cứu hiện tại.
 * @returns {Promise<object|null>} Bản ghi hợp lệ hoặc null.
 */
async function getValid(id, ownerId, requestId) {
  const memoryRow = await db.get(
    `SELECT * FROM agent_memories
     WHERE id = $1
       AND owner_id = $2
       AND status = 'verified'
       AND (request_id IS NOT DISTINCT FROM $3 OR kind = 'cross_research')`,
    [id, ownerId, requestId],
  );
  if (!memoryRow) {
    return null;
  }

  const validated = await validate(memoryRow, ownerId);
  return validated.valid ? validated : null;
}

/**
 * Lưu ứng viên bộ nhớ dạng trích xuất nguyên văn (candidate) từ các trích dẫn đã kiểm chứng.
 * Việc phê duyệt lên 'verified' luôn do chủ sở hữu chủ động thực hiện.
 * Chặn tự động lưu khi nội dung chứa dữ liệu nhạy cảm.
 *
 * @param {object} session - Phiên chat hiện tại.
 * @param {string} messageId - ID tin nhắn assistant vừa lưu.
 * @param {Array<object>} citations - Danh sách trích dẫn hợp lệ của câu trả lời.
 */
async function candidates(session, messageId, citations) {
  for (const citation of citations.slice(0, MAX_MEMORY_CANDIDATES_PER_TURN)) {
    // Không nhân bản lại trích dẫn vốn đã đến từ bộ nhớ đã duyệt
    if (citation.memoryId) {
      continue;
    }

    const content = normalize(citation.quote).slice(0, MAX_MEMORY_QUOTE_CHARS);
    if (content.length < MIN_MEMORY_QUOTE_CHARS) {
      continue;
    }
    if (containsSensitiveData(content)) {
      continue;
    }

    const contentHash = hash(content);
    await db.transaction(async (tx) => {
      const liveSource = await resolve(
        {
          kind: citation.kind,
          reference_id: citation.referenceId,
          document_id: citation.documentId,
          page: citation.page,
          source_id: citation.sourceId,
        },
        session.owner_id,
        tx,
      );

      const isVerifiedAgainstLive =
        liveSource &&
        liveSource.versionHash === citation.versionHash &&
        normalize(liveSource.content).includes(content);
      if (!isVerifiedAgainstLive) {
        return;
      }

      const existingCount = await tx.get(
        "SELECT COUNT(*) AS n FROM agent_memories WHERE owner_id=$1",
        [session.owner_id],
      );
      if (Number(existingCount.n) >= MAX_MEMORIES_PER_OWNER) {
        return;
      }

      const memoryId = randomUUID();
      const inserted = await tx.run(
        `INSERT INTO agent_memories
           (id, owner_id, request_id, message_id, kind, content, content_hash, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'research', $5, $6, 'candidate', $7, $8)
         ON CONFLICT DO NOTHING`,
        [
          memoryId,
          session.owner_id,
          session.request_id,
          messageId,
          content,
          contentHash,
          now(),
          now(),
        ],
      );
      if (!inserted.changes) {
        return;
      }

      await tx.run(
        `INSERT INTO memory_evidence_links
           (memory_id, kind, reference_id, document_id, page, source_id, version_hash, quote)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          memoryId,
          citation.kind,
          citation.referenceId,
          citation.documentId || null,
          citation.page || null,
          citation.sourceId || null,
          citation.versionHash,
          content,
        ],
      );
    });
  }
}

/**
 * Liệt kê hoặc tìm kiếm bộ nhớ của người dùng theo từ khóa FTS và trạng thái.
 *
 * @param {string} ownerId - ID chủ sở hữu.
 * @param {string} query - Từ khóa tìm kiếm tùy chọn.
 * @param {string} status - Trạng thái lọc tùy chọn (candidate, verified, rejected, stale).
 * @returns {Promise<Array<object>>} Danh sách bộ nhớ đã kiểm tra tính hợp lệ.
 */
async function list(ownerId, query = "", status) {
  check(
    !status || ["candidate", "verified", "rejected", "stale"].includes(status),
    "Invalid memory status",
  );

  const params = [ownerId];
  const whereClauses = ["m.owner_id=$1"];

  if (query) {
    const normalizedQuery = match(query);
    if (!normalizedQuery) {
      return [];
    }
    params.push(normalizedQuery);
    whereClauses.push(`m.search_vector @@ research_query($${params.length})`);
  }

  if (status) {
    params.push(status);
    whereClauses.push(`m.status=$${params.length}`);
  }

  const orderBy = query
    ? "ts_rank_cd(m.search_vector, research_query($2)) DESC, m.updated_at DESC"
    : "m.updated_at DESC";

  const rows = await db.all(
    `SELECT m.* FROM agent_memories m WHERE ${whereClauses.join(" AND ")} ORDER BY ${orderBy} LIMIT ${MAX_LIST_RESULTS}`,
    params,
  );

  const validatedList = [];
  for (const row of rows) {
    validatedList.push(await validate(row, ownerId));
  }
  return validatedList.filter((item) => !status || item.status === status);
}

/**
 * Phê duyệt ứng viên bộ nhớ sau khi tái xác minh nguồn gốc trong transaction.
 * Không bao giờ phục hồi nguồn đã bị đánh dấu stale.
 *
 * @param {string} id - ID mục bộ nhớ.
 * @param {string} ownerId - ID chủ sở hữu.
 * @param {boolean} crossResearch - Cho phép tái sử dụng giữa nhiều nghiên cứu hay không.
 * @returns {Promise<{ status: string }>}
 */
async function approve(id, ownerId, crossResearch) {
  const outcome = await db.transaction(async (tx) => {
    const memoryRow = await tx.get(
      "SELECT * FROM agent_memories WHERE id=$1 AND owner_id=$2",
      [id, ownerId],
    );
    check(memoryRow, "Memory not found", 404);
    check(
      memoryRow.status === "candidate" || memoryRow.status === "verified",
      "Only current candidates can be approved",
      409,
    );

    const validated = await validate(memoryRow, ownerId, tx);
    if (!validated.valid) {
      return { stale: true };
    }

    const timestamp = now();
    await tx.run(
      `UPDATE agent_memories
       SET status = 'verified', kind = $1, verification_json = $2, updated_at = $3
       WHERE id = $4 AND owner_id = $5`,
      [
        crossResearch ? "cross_research" : "research",
        JSON.stringify({
          approvedBy: ownerId,
          approvedAt: timestamp,
          sourceValidatedAt: timestamp,
          method: "human-reviewed-extractive-quote",
        }),
        timestamp,
        id,
        ownerId,
      ],
    );
    return { status: "verified" };
  });

  check(!outcome.stale, "Memory source is stale", 409);
  return outcome;
}

/**
 * Tác vụ bảo trì định kỳ (được gọi bởi WF04): rà soát tối đa 200 bộ nhớ của chủ sở hữu
 * để phát hiện và đánh dấu 'stale' các mục có nguồn gốc đã thay đổi.
 *
 * @param {string} ownerId - ID chủ sở hữu.
 * @returns {Promise<{ checked: number, stale: number }>}
 */
async function maintain(ownerId) {
  check(typeof ownerId === "string" && ownerId.length > 0, "Memory owner required");

  return db.transaction(async (tx) => {
    const rows = await tx.all(
      `SELECT * FROM agent_memories
       WHERE owner_id = $1 AND status IN ('candidate', 'verified')
       ORDER BY last_checked_at ASC NULLS FIRST
       LIMIT $2`,
      [ownerId, MAX_MAINTENANCE_BATCH],
    );

    let staleCount = 0;
    for (const row of rows) {
      const validated = await validate(row, ownerId, tx);
      if (!validated.valid) {
        staleCount++;
      }
      await tx.run(
        "UPDATE agent_memories SET last_checked_at=$1 WHERE id=$2 AND owner_id=$3",
        [now(), row.id, ownerId],
      );
    }

    return { checked: rows.length, stale: staleCount };
  });
}

module.exports = {
  resolve,
  validate,
  getValid,
  candidates,
  list,
  approve,
  maintain,
  containsSensitiveData,
};
