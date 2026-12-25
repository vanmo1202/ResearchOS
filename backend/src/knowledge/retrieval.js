/**
 * Tầng truy xuất RAG cục bộ cho AI Research Chat.
 *
 * Nhiệm vụ chính:
 * - Xác thực quyền sở hữu và trạng thái sẵn sàng của các tài liệu PDF gắn với phiên chat (theo lô để giảm truy vấn DB).
 * - Truy xuất đoạn văn bản từ PDF bằng PostgreSQL Full-Text Search (mở rộng từ đồng nghĩa song ngữ Việt–Anh).
 * - Lấy mẫu đại diện (đầu – giữa – cuối) cho câu hỏi tóm tắt/tổng quan PDF dài.
 * - Truy xuất nguồn nghiên cứu (legacy sources), bằng chứng (evidence) và bộ nhớ đã duyệt (verified memories).
 * - Chấm điểm mức độ liên quan, khử trùng lặp (chính xác + gần đúng) và giới hạn dung lượng ngữ cảnh an toàn.
 */

const { db, check, hash, normalize } = require("./common");
const { createChunks } = require("../services/chunk.service");
const sourceModel = require("../models/source.model");
const requestModel = require("../models/request.model");
const sourceRelevance = require("../services/source-relevance.service");
const sourceQuality = require("../services/source-quality.service");
const { scoreChunk } = require("../services/relevance.service");
const { fold } = require("./unified-routing");

// Các giới hạn an toàn cho RAG cục bộ
const MAX_SOURCE_RECORDS = 40;
const MAX_FTS_DOCUMENT_CHUNKS = 24;
const MAX_OVERVIEW_CHUNKS = 8;
const MAX_EVIDENCE_ROWS = 200;
const MAX_RETURNED_CHUNKS = 8;
const MAX_CONTEXT_CHARS = 10000;
const MIN_RELEVANCE_SCORE = 0.05;
const NEAR_DUPLICATE_THRESHOLD = 0.8;
const MAX_EXPANDED_FTS_TERMS = 40;

// Từ điển thuật ngữ song ngữ Việt–Anh bổ sung dành riêng cho RAG Chat (không ảnh hưởng WF01)
const CHAT_BILINGUAL_SYNONYMS = [
  ["retrieval augmented generation", "rag", "truy xuat tang cuong", "hoi dap tai lieu"],
  ["neural network", "mang no ron", "deep learning", "hoc sau"],
  ["vector embedding", "embedding", "vector", "nhung van ban"],
  ["energy storage", "luu tru nang luong", "bess", "pin luu tru", "thuy dien tich nang"],
  ["solar energy", "nang luong mat troi", "photovoltaic", "dien mat troi", "quang dien"],
  ["derivative", "dao ham", "integral", "tich phan", "calculus", "giai tich"],
  ["probability", "xac suat", "statistics", "thong ke", "variance", "phuong sai"],
  ["restoring force", "luc phuc hoi", "period", "chu ky", "frequency", "tan so", "amplitude", "bien do"],
  ["cybersecurity", "bao mat", "an toan thong tin", "authentication", "xac thuc", "authorization", "phan quyen"],
  ["full text search", "tim kiem toan van", "index", "chi muc", "query", "truy van"],
  ["cache", "bo nho dem", "latency", "do tre", "throughput", "thong luong"],
  ["hallucination", "ao giac", "citation", "trich dan", "verification", "kiem chung", "xac minh"],
];

const OVERVIEW_INTENT_PATTERN =
  /tom tat|tong quan|noi dung (chinh|file|tai lieu)|muc luc|summari[sz]e|overview|key points/;

/**
 * Tạo mã băm phiên bản cho bản ghi nguồn nghiên cứu để phát hiện thay đổi trong lúc trả lời.
 *
 * @param {object} source - Bản ghi nguồn (có contentVi/content và url).
 * @returns {string} Chuỗi băm SHA-256.
 */
function sourceHash(source) {
  return hash(JSON.stringify([source.contentVi || source.content || "", source.url]));
}

/**
 * Mở rộng danh sách từ khóa tìm kiếm bằng từ đồng nghĩa song ngữ Việt–Anh
 * để PostgreSQL Full-Text Search (research_query) truy xuất trúng cả tài liệu tiếng Anh và tiếng Việt.
 *
 * @param {string} question - Câu hỏi của người dùng.
 * @returns {string[]} Danh sách thuật ngữ đã loại trùng, giới hạn tối đa MAX_EXPANDED_FTS_TERMS.
 */
function expandSearchTerms(question) {
  const baseTerms = sourceRelevance.searchTerms(question);
  const foldedQuestion = ` ${fold(question)} `;
  const extraTerms = [];

  for (const synonymGroup of CHAT_BILINGUAL_SYNONYMS) {
    const matched = synonymGroup.some((term) => foldedQuestion.includes(` ${term} `));
    if (matched) {
      extraTerms.push(...synonymGroup);
    }
  }

  return [...new Set([...baseTerms, ...extraTerms])].slice(0, MAX_EXPANDED_FTS_TERMS);
}

/**
 * Xây dựng chuỗi truy vấn an toàn cho hàm PostgreSQL `research_query($1)`.
 *
 * @param {string} question - Câu hỏi gốc.
 * @returns {string} Chuỗi các cụm từ đặt trong dấu ngoặc kép, hoặc chuỗi rỗng.
 */
function buildFtsQuery(question) {
  return expandSearchTerms(question)
    .map((term) => `"${term.replace(/"/g, "")}"`)
    .filter((term) => term.length > 2)
    .join(" ");
}

/**
 * Kiểm tra hai đoạn văn bản có gần trùng nhau hay không dựa trên độ tương đồng Jaccard 4-gram.
 * Giúp loại bỏ các đoạn chunk gối đầu hoặc trùng nội dung giữa nhiều nguồn, tiết kiệm token.
 *
 * @param {string} textA - Đoạn văn bản thứ nhất.
 * @param {string} textB - Đoạn văn bản thứ hai.
 * @returns {boolean} true nếu hai đoạn trùng hoặc gần trùng (>= 80%).
 */
function isNearDuplicate(textA, textB) {
  const normalizedA = normalize(textA);
  const normalizedB = normalize(textB);
  if (normalizedA === normalizedB) {
    return true;
  }

  const buildShingles = (value) => {
    const words = fold(value).split(/\s+/).filter(Boolean).slice(0, 600);
    if (words.length < 4) {
      return new Set(words);
    }
    const shingles = new Set();
    for (let i = 0; i <= words.length - 4; i++) {
      shingles.add(words.slice(i, i + 4).join(" "));
    }
    return shingles;
  };

  const setA = buildShingles(textA);
  const setB = buildShingles(textB);
  if (setA.size === 0 || setB.size === 0) {
    return false;
  }

  let intersection = 0;
  for (const shingle of setA) {
    if (setB.has(shingle)) {
      intersection++;
    }
  }

  const union = setA.size + setB.size - intersection;
  return union > 0 && intersection / union >= NEAR_DUPLICATE_THRESHOLD;
}

/**
 * Kiểm tra theo lô (batch) quyền sở hữu, trạng thái sẵn sàng và liên kết nghiên cứu
 * của danh sách PDF đính kèm trong phiên chat (thay thế vòng lặp N+1 truy vấn DB).
 *
 * @param {object} session - Bản ghi chat_sessions.
 * @param {string[]} documentIds - Danh sách ID tài liệu PDF cần kiểm tra.
 */
async function validateAttachedDocuments(session, documentIds) {
  const docRows = await db.all(
    "SELECT id,status FROM documents WHERE id=ANY($1::text[]) AND owner_id=$2 AND deleted_at IS NULL",
    [documentIds, session.owner_id],
  );
  const docsById = new Map(docRows.map((row) => [row.id, row]));

  let attachedIds = null;
  if (session.request_id !== null) {
    const linkRows = await db.all(
      "SELECT document_id FROM research_documents WHERE request_id=$1 AND document_id=ANY($2::text[]) AND owner_id=$3",
      [session.request_id, documentIds, session.owner_id],
    );
    attachedIds = new Set(linkRows.map((row) => row.document_id));
  }

  // Giữ nguyên thứ tự kiểm tra và mã lỗi HTTP cũ cho từng tài liệu
  for (const documentId of documentIds) {
    const doc = docsById.get(documentId);
    check(doc, "Document not found", 404);
    check(doc.status === "ready", "Document not ready", 409);
    if (attachedIds !== null) {
      check(attachedIds.has(documentId), "Document no longer attached", 409);
    }
  }
}

/**
 * Chuyển đổi một bản ghi chunk PDF trong DB thành đối tượng ngữ cảnh chuẩn cho Chat.
 *
 * @param {object} row - Bản ghi từ document_chunks kết hợp documents.
 * @param {{ overview?: boolean }} options - Đánh dấu nếu là trích đoạn tổng quan.
 * @returns {object} Đối tượng context chuẩn.
 */
function formatDocumentChunk(row, options = {}) {
  return {
    kind: "document",
    referenceId: row.id,
    documentId: row.document_id,
    page: row.page,
    content: row.content,
    title: row.filename,
    versionHash: hash(row.sha256 + row.content_hash),
    ftsRank: Number(row.rank || 0),
    verificationStatus: "verified",
    ...(options.overview ? { overview: true } : {}),
  };
}

/**
 * Lấy trích đoạn đại diện (đầu – giữa – cuối) cho câu hỏi tóm tắt/tổng quan PDF dài.
 * Giúp AI bao quát được cả phần mở đầu, nội dung chính và kết luận của tài liệu nhiều trang.
 *
 * @param {object} session - Phiên chat hiện tại.
 * @param {string[]} documentIds - Danh sách ID PDF hợp lệ.
 * @returns {Promise<Array<object>>} Danh sách trích đoạn đại diện.
 */
async function fetchDocumentOverviewExcerpts(session, documentIds) {
  const rows = await db.all(
    `SELECT * FROM (
       SELECT c.*, d.filename, d.sha256,
              row_number() OVER (PARTITION BY c.document_id ORDER BY c.page, c.chunk_index) AS sample,
              count(*) OVER (PARTITION BY c.document_id) AS total_chunks
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE d.id = ANY($1::text[])
         AND d.owner_id = $2
         AND d.status = 'ready'
         AND d.deleted_at IS NULL
     ) snippets
     WHERE sample <= 2
        OR (total_chunks >= 5 AND sample = ((total_chunks + 1) / 2))
        OR (total_chunks >= 4 AND sample = total_chunks)
     ORDER BY sample, document_id
     LIMIT $3`,
    [documentIds, session.owner_id, MAX_OVERVIEW_CHUNKS],
  );
  return rows.map((row) => formatDocumentChunk(row, { overview: true }));
}

/**
 * Đọc danh sách nguồn web legacy của một nghiên cứu và tách thành các chunk có thể trích dẫn.
 * Chỉ chấp nhận nguồn Tavily có URL nghiên cứu hợp lệ.
 *
 * @param {string} requestId - ID yêu cầu nghiên cứu.
 * @returns {Promise<Array<object>>} Danh sách chunk từ nguồn nghiên cứu.
 */
async function sourceContexts(requestId) {
  const request = await requestModel.findById(requestId);
  const rawSources = await sourceModel.getSourcesByRequestId(requestId);
  const eligible = sourceRelevance.eligibleSources(request || {}, rawSources).slice(0, MAX_SOURCE_RECORDS);

  return eligible
    .filter((source) => source.provider === "tavily" && sourceQuality.isResearchUrl(source.url))
    .flatMap((source) =>
      createChunks(requestId, source).map((chunk) => ({
        kind: "source",
        referenceId: chunk.id,
        sourceId: source.id,
        content: chunk.content,
        title: source.displayTitle || source.titleVi || source.title,
        url: source.url,
        versionHash: sourceHash(source),
        verificationStatus: "unverified",
      })),
    );
}

/**
 * Tính điểm mức độ liên quan cho một đoạn ngữ cảnh.
 * Kết hợp điểm lexical từ scoreChunk với thứ hạng FTS từ PostgreSQL (khi có)
 * và cộng nhẹ ưu tiên cho bằng chứng / bộ nhớ đã xác minh.
 *
 * @param {string} question - Câu hỏi của người dùng.
 * @param {object} candidate - Đoạn ngữ cảnh cần chấm điểm.
 * @returns {number} Điểm liên quan trong khoảng [0, 1.25].
 */
function scoreCandidate(question, candidate) {
  if (candidate.overview) {
    return 1;
  }

  const lexicalScore = scoreChunk(question, candidate.content);
  let baseScore = lexicalScore;

  // Nếu FTS PostgreSQL tìm trúng bằng thuật ngữ song ngữ mở rộng nhưng scoreChunk = 0,
  // kiểm tra mức độ khớp từ khóa trực tiếp để không bỏ sót tài liệu chuyên ngành dài.
  if (baseScore <= 0 && candidate.ftsRank > 0) {
    const expandedTerms = expandSearchTerms(question);
    const foldedContent = ` ${fold(candidate.content)} `;
    const matchedCount = expandedTerms.filter(
      (term) => term.length >= 2 && foldedContent.includes(` ${fold(term)} `),
    ).length;

    if (matchedCount >= 2 || (expandedTerms.length === 1 && matchedCount === 1)) {
      baseScore = Math.min(0.45, 0.15 + matchedCount * 0.08);
    }
  }

  if (baseScore <= 0) {
    return 0;
  }

  // Cộng điểm thưởng nhỏ cho thứ hạng FTS và mức độ tin cậy của loại nguồn
  const ftsBonus = candidate.ftsRank > 0 ? Math.min(0.12, candidate.ftsRank * 0.2) : 0;
  let trustBonus = 0;
  if (candidate.memoryId) {
    trustBonus = 0.08;
  } else if (candidate.kind === "evidence") {
    trustBonus = 0.06;
  } else if (candidate.kind === "document") {
    trustBonus = 0.04;
  }

  return Number((baseScore + ftsBonus + trustBonus).toFixed(4));
}

/**
 * Truy xuất và xếp hạng các đoạn ngữ cảnh (PDF, bằng chứng, nguồn nghiên cứu, bộ nhớ đã duyệt)
 * mà phiên chat được phép sử dụng cho câu hỏi hiện tại.
 *
 * @param {object} session - Bản ghi chat_sessions.
 * @param {string} question - Câu hỏi cần truy xuất ngữ cảnh.
 * @param {number} topK - Số lượng đoạn tối đa mong muốn (mặc định 6, trần 8).
 * @returns {Promise<Array<object>>} Danh sách đoạn ngữ cảnh đã gắn contextId (C1..Cn).
 */
async function retrieve(session, question, topK = 6) {
  const candidates = [];
  const docIds = JSON.parse(session.document_ids_json || "[]");

  // Bước 1: Xác thực và truy xuất các đoạn PDF đính kèm (nếu phiên cho phép dùng tài liệu)
  if (session.scope !== "research" && docIds.length > 0) {
    await validateAttachedDocuments(session, docIds);

    const ftsQuery = buildFtsQuery(question);
    if (ftsQuery) {
      const rows = await db.all(
        `SELECT c.*, d.filename, d.sha256, ts_rank_cd(c.search_vector, research_query($1)) AS rank
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE c.search_vector @@ research_query($1)
           AND d.owner_id = $2
           AND d.status = 'ready'
           AND d.deleted_at IS NULL
           AND d.id = ANY($3::text[])
         ORDER BY rank DESC, c.legacy_position
         LIMIT $4`,
        [ftsQuery, session.owner_id, docIds, MAX_FTS_DOCUMENT_CHUNKS],
      );
      candidates.push(...rows.map((row) => formatDocumentChunk(row)));
    }

    // Nếu người dùng yêu cầu tóm tắt / tổng quan, bổ sung các đoạn đại diện đầu–giữa–cuối PDF
    if (OVERVIEW_INTENT_PATTERN.test(fold(question))) {
      const overviewChunks = await fetchDocumentOverviewExcerpts(session, docIds);
      candidates.push(...overviewChunks);
    }
  }

  // Bước 2: Truy xuất bằng chứng và nguồn nghiên cứu legacy (nếu phiên gắn với nghiên cứu)
  if (session.request_id && session.scope !== "documents") {
    const [evidenceRows, currentSources] = await Promise.all([
      db.all(
        `SELECT e.*, s.title_vi, s.title, s.url, s.content_vi, s.content
         FROM evidence e
         JOIN sources s ON s.id = e.source_id
         WHERE e.request_id = $1 AND s.request_id = $2
         ORDER BY e.relevance_score DESC
         LIMIT $3`,
        [session.request_id, session.request_id, MAX_EVIDENCE_ROWS],
      ),
      sourceContexts(session.request_id),
    ]);

    const currentChunksById = new Map(currentSources.map((chunk) => [chunk.referenceId, chunk]));
    for (const row of evidenceRows) {
      // Chỉ nhận bằng chứng còn khớp đúng chunk và source hiện hữu
      if (currentChunksById.get(row.chunk_id)?.sourceId !== row.source_id) {
        continue;
      }
      candidates.push({
        kind: "evidence",
        referenceId: row.id,
        sourceId: row.source_id,
        content: row.evidence_text,
        title: row.title_vi || row.title,
        url: row.url,
        versionHash: hash(
          row.evidence_text +
            sourceHash({
              contentVi: row.content_vi,
              content: row.content,
              url: row.url,
            }),
        ),
        verificationStatus: "verified",
      });
    }
    candidates.push(...currentSources);
  }

  // Bước 3: Nạp các bộ nhớ đã được người dùng phê duyệt (chỉ trong chế độ combined)
  if (session.scope === "combined") {
    const memoryService = require("./memory");
    const memoryIds = JSON.parse(session.memory_ids_json || "[]");
    for (const memoryId of memoryIds) {
      const validMemory = await memoryService.getValid(memoryId, session.owner_id, session.request_id);
      if (!validMemory) {
        continue;
      }
      for (const link of validMemory.links) {
        const originalSource = await memoryService.resolve(link, session.owner_id);
        if (originalSource) {
          candidates.push({
            ...originalSource,
            memoryId: validMemory.id,
            title: `Bộ nhớ: ${originalSource.title}`,
            verificationStatus: "verified",
          });
        }
      }
    }
  }

  // Bước 4: Chấm điểm, sắp xếp giảm dần theo mức độ liên quan và loại bỏ trùng lặp gần đúng
  const ranked = candidates
    .map((candidate) => ({ ...candidate, score: scoreCandidate(question, candidate) }))
    .filter((candidate) => candidate.score > MIN_RELEVANCE_SCORE)
    .sort((a, b) => b.score - a.score);

  const deduplicated = [];
  for (const candidate of ranked) {
    const duplicated = deduplicated.some((kept) => isNearDuplicate(kept.content, candidate.content));
    if (!duplicated) {
      deduplicated.push(candidate);
    }
  }

  // Bước 5: Cắt theo giới hạn số đoạn và tổng ký tự để bảo vệ ngân sách token
  const maxItems = Math.min(MAX_RETURNED_CHUNKS, Math.max(1, topK));
  const selected = [];
  let totalChars = 0;

  for (const candidate of deduplicated) {
    if (selected.length >= maxItems) {
      break;
    }
    if (totalChars + candidate.content.length > MAX_CONTEXT_CHARS) {
      continue;
    }
    totalChars += candidate.content.length;
    const { ftsRank: _ftsRank, ...cleanCandidate } = candidate;
    selected.push({
      ...cleanCandidate,
      contextId: `C${selected.length + 1}`,
    });
  }

  return selected;
}

module.exports = {
  retrieve,
  sourceContexts,
  sourceHash,
  expandSearchTerms,
  buildFtsQuery,
  isNearDuplicate,
};
