/**
 * Quản lý phạm vi nghiên cứu và truy xuất ngữ cảnh từ kết quả WF01 (chỉ đọc).
 *
 * Nhiệm vụ chính:
 * - Kiểm tra câu hỏi có thuộc phạm vi nghiên cứu đang chọn hay không (guard) trước khi gọi AI.
 * - Nạp đề bài, câu hỏi nghiên cứu, trạng thái lượt chạy (completed/partial/running) từ PostgreSQL.
 * - Truy xuất các đoạn liên quan từ source_chunks_v2, analysis_versions, report_versions và legacy reports.
 * - Tái xác minh bản ghi nguồn (resolve) trong transaction trước khi lưu trích dẫn vào tin nhắn.
 * - Không bao giờ chấp nhận nguồn provider='mock' hoặc nguồn ngoài chủ sở hữu làm trích dẫn thật.
 */

const { db, research: ownedResearch, hash } = require("./common");
const topical = require("../services/source-relevance.service");
const { isResearchUrl } = require("../services/source-quality.service");
const { followupIntent, fold } = require("./unified-routing");
const { expandSearchTerms } = require("./retrieval");

const REFUSAL =
  "Chat này chỉ hỗ trợ nghiên cứu đang chọn. Hãy đặt câu hỏi liên quan hoặc chọn nghiên cứu khác.";

const MAX_RESEARCH_QUESTIONS = 12;
const MAX_ANALYSIS_GAPS = 8;
const MAX_REPORT_PASSAGE_CHARS = 5000;
const MIN_REPORT_PASSAGE_CHARS = 12;
const MAX_TRUSTED_REPORT_REFS = 40;

// Các họ khái niệm song ngữ giúp kết nối thuật ngữ liên quan mà không đòi hỏi lặp nguyên văn tiêu đề.
// Lưu ý: Không gộp chung các lĩnh vực khác bản chất (ví dụ: vật lý và tài chính).
const CONCEPT_FAMILIES = [
  [
    "harmonicmotion",
    "springmass",
    "hookelaw",
    "mechanicaloscillation",
    "pendulum",
    "spring",
    "restoring force",
    "luc phuc hoi",
    "chu ky",
    "tan so",
    "bien do",
    "co nang",
    "frequency",
    "oscillation",
    "physics",
  ],
  [
    "ai",
    "machinelearning",
    "retrieval",
    "questionanswering",
    "rag",
    "embedding",
    "hallucination",
    "ao giac",
    "vector",
    "neural",
    "llm",
    "chatbot",
    "transformer",
    "deep learning",
    "hoc sau",
  ],
  [
    "react",
    "node",
    "software",
    "code",
    "algorithm",
    "algorithmcomplexity",
    "timecomplexity",
    "spacecomplexity",
    "bigo",
    "programming",
    "python",
    "javascript",
    "database",
    "sql",
    "index",
    "chi muc",
    "phan mem",
    "bao mat",
    "cybersecurity",
    "authentication",
  ],
  [
    "renewableenergy",
    "solar",
    "nang luong",
    "climatechange",
    "carbonpricing",
    "photovoltaic",
    "dien mat troi",
    "energy",
    "energy storage",
    "luu tru nang luong",
    "bess",
    "pin luu tru",
    "thuy dien tich nang",
  ],
  [
    "inflation",
    "monetarypolicy",
    "stockmarket",
    "crudeoil",
    "foreignexchange",
    "gold",
    "gia vang",
    "ty gia",
    "lai suat",
    "tai chinh",
    "finance",
  ],
  ["education", "university", "giang day", "teaching", "learning", "sinh vien"],
  ["frenchrevolution", "history", "chien tranh", "war", "revolution"],
  ["health", "suc khoe", "benh", "disease", "medicine", "medical"],
  [
    "math",
    "toan hoc",
    "calculus",
    "giai tich",
    "dao ham",
    "tich phan",
    "xac suat",
    "probability",
    "thong ke",
    "statistics",
  ],
];

const FREE_OFFTOPIC_TASK_PATTERN =
  /viet (bai )?tho|tho tinh|tam su|ke chuyen cuoi|love poem|tell (me )?a joke/;

const GENERIC_STUDY_QUESTION_PATTERN =
  /^(giai thich (ro|them)|cho (toi )?vi du|phan tich (uu|nhuoc)|co bang chung|nguon nao|ket luan|tom tat|explain (this|the conclusion)|which sources|what evidence)/;

const GAP_OR_COVERAGE_QUESTION_PATTERN =
  /bang chung.*(thieu|chua)|con thieu|gap|missing|coverage|tin cay|xac minh|partial/;

/**
 * Kiểm tra nguồn có phải nguồn web thật từ Tavily với URL nghiên cứu hợp lệ hay không.
 *
 * @param {object} source - Bản ghi nguồn cần kiểm tra.
 * @returns {boolean} true nếu là nguồn nghiên cứu thật.
 */
function isRealResearchSource(source) {
  return Boolean(source && source.provider === "tavily" && isResearchUrl(source.url));
}

/**
 * Kiểm tra chuỗi đã chuẩn hóa có chứa trọn vẹn một cụm từ hay không.
 */
function containsWholeTerm(normalizedText, term) {
  return ` ${normalizedText} `.includes(` ${term} `);
}

/**
 * Tìm danh sách chỉ số họ khái niệm (CONCEPT_FAMILIES) xuất hiện trong văn bản chuẩn hóa.
 */
function detectConceptFamilies(canonicalText) {
  const matchedIndices = [];
  for (let i = 0; i < CONCEPT_FAMILIES.length; i++) {
    const terms = CONCEPT_FAMILIES[i];
    if (terms.some((term) => containsWholeTerm(canonicalText, term))) {
      matchedIndices.push(i);
    }
  }
  return matchedIndices;
}

/**
 * Kiểm tra câu hỏi có nằm trong phạm vi nghiên cứu đang chọn hay không.
 * Trả về 3 trạng thái:
 * - "related": chắc chắn liên quan (cho phép xử lý bình thường).
 * - "unrelated": chắc chắn lạc đề hoặc tác vụ tự do không liên quan (từ chối ngay không tốn AI).
 * - "uncertain": chưa chắc chắn về mặt từ vựng (sẽ để bước AI kiểm tra ngữ nghĩa quyết định).
 *
 * @param {string} question - Câu hỏi của người dùng.
 * @param {object} study - Thông tin nghiên cứu từ hàm load().
 * @param {Array<object>} history - Lịch sử tin nhắn đã hoàn tất.
 * @returns {"related" | "unrelated" | "uncertain"}
 */
function guard(question, study, history = []) {
  const canonicalQuestion = topical.canonical(question);
  const scopeText = [study.topic, study.goal, ...(study.questions || [])].join(" ");
  const canonicalScope = topical.canonical(scopeText);

  const questionFamilies = detectConceptFamilies(canonicalQuestion);
  const scopeFamilies = detectConceptFamilies(canonicalScope);

  const lexicalProfile = topical.profile({
    topic: study.topic,
    scope: study.questions?.join(" "),
    goal: study.goal,
  });
  const hasLexicalAgreement = topical.match(question, lexicalProfile).relevant;

  // Cho phép mở rộng tự nhiên giữa nhóm AI (index 1) và Kỹ thuật phần mềm/Thuật toán (index 2)
  const hasFamilyOverlap = questionFamilies.some(
    (familyIndex) =>
      scopeFamilies.includes(familyIndex) ||
      (familyIndex === 1 && scopeFamilies.includes(2)) ||
      (familyIndex === 2 && scopeFamilies.includes(1)),
  );

  const foldedQuestion = fold(question);

  // Tác vụ giải trí/tự do ngoài nghiên cứu bị từ chối ngay nếu không khớp đề tài
  if (FREE_OFFTOPIC_TASK_PATTERN.test(foldedQuestion) && !hasLexicalAgreement) {
    return "unrelated";
  }

  // Nếu câu hỏi rơi rõ vào họ khái niệm khác hoàn toàn với họ của đề tài → từ chối sớm
  if (
    questionFamilies.length > 0 &&
    scopeFamilies.length > 0 &&
    !hasFamilyOverlap &&
    !hasLexicalAgreement
  ) {
    return "unrelated";
  }

  if (hasLexicalAgreement || hasFamilyOverlap) {
    return "related";
  }

  // Các câu hỏi chung về kết luận/bằng chứng/ví dụ không nêu lĩnh vực ngoại lai
  if (GENERIC_STUDY_QUESTION_PATTERN.test(foldedQuestion) && questionFamilies.length === 0) {
    return "related";
  }

  // Câu hỏi tiếp nối sau một lượt đã xác nhận liên quan
  const hasRelatedHistory = history.some((message) => message.research?.scopeVerdict === "related");
  if (followupIntent(foldedQuestion) && questionFamilies.length === 0 && hasRelatedHistory) {
    return "related";
  }

  // Không bác bỏ máy móc khi chỉ thiếu trùng từ khóa: chuyển sang đánh giá ngữ nghĩa cùng bước trả lời
  return "uncertain";
}

/**
 * Nạp thông tin đề bài, câu hỏi nghiên cứu và trạng thái mới nhất của lượt chạy WF01 (chỉ đọc).
 *
 * @param {string} requestId - ID yêu cầu nghiên cứu.
 * @param {string} ownerId - ID chủ sở hữu (bắt buộc kiểm tra phân quyền).
 * @returns {Promise<object>} Đối tượng study dùng cho guard(), retrieve() và prompt AI.
 */
async function load(requestId, ownerId) {
  const requestRow = await ownedResearch(requestId, ownerId);

  const latestRun = await db.get(
    "SELECT id, status FROM research_runs WHERE request_id=$1 ORDER BY created_at DESC, legacy_position DESC LIMIT 1",
    [requestId],
  );

  let plannedJob = null;
  let latestAnalysis = null;
  let latestReport = null;

  if (latestRun) {
    [plannedJob, latestAnalysis, latestReport] = await Promise.all([
      db.get(
        "SELECT output_json FROM stage_jobs WHERE run_id=$1 AND stage='planning' AND status='succeeded' ORDER BY legacy_position DESC LIMIT 1",
        [latestRun.id],
      ),
      db.get(
        "SELECT coverage_status FROM analysis_versions WHERE run_id=$1 ORDER BY legacy_position DESC LIMIT 1",
        [latestRun.id],
      ),
      db.get(
        "SELECT status FROM report_versions WHERE run_id=$1 ORDER BY legacy_position DESC LIMIT 1",
        [latestRun.id],
      ),
    ]);
  }

  const legacyPlans = await db.all(
    "SELECT DISTINCT research_question FROM plans WHERE request_id=$1 LIMIT $2",
    [requestId, MAX_RESEARCH_QUESTIONS],
  );

  const plan = plannedJob ? JSON.parse(plannedJob.output_json)?.plan : null;
  const planQuestions = (plan?.researchQuestions || []).map((item) =>
    typeof item === "string" ? item : item.question,
  );
  const mergedQuestions = [
    ...new Set([...planQuestions, ...legacyPlans.map((row) => row.research_question)]),
  ]
    .filter(Boolean)
    .slice(0, MAX_RESEARCH_QUESTIONS);

  return {
    id: requestId,
    topic: requestRow.topic,
    goal: requestRow.goal,
    scope: requestRow.scope,
    runId: latestRun?.id || null,
    runStatus: latestRun?.status || requestRow.status || "created",
    coverageStatus: latestAnalysis?.coverage_status || null,
    reportStatus: latestReport?.status || null,
    questions: mergedQuestions,
    plan: plan ? { searchQueries: (plan.searchQueries || []).slice(0, 4) } : null,
  };
}

/**
 * Chuẩn hóa đoạn nguồn thu thập (source_chunks_v2) sang định dạng ngữ cảnh chat.
 */
function buildSourceContext(row) {
  if (!isRealResearchSource(row)) {
    return null;
  }
  return {
    kind: "source",
    recordType: "run_source",
    provider: row.provider,
    runId: row.run_id,
    sourceId: row.source_version_id,
    referenceId: row.id,
    content: row.content,
    title: row.title,
    url: row.url,
    versionHash: hash(row.content + row.content_hash + row.url),
    retrievedAt: row.collected_at,
    verificationStatus: "unverified",
  };
}

/**
 * Chuẩn hóa một mục bằng chứng (analysis_versions.evidence_json) sang định dạng ngữ cảnh chat.
 * Chỉ chấp nhận mục có originalQuote nằm thật trong nội dung source_chunks_v2.
 */
function buildEvidenceContext(row) {
  if (!isRealResearchSource(row)) {
    return null;
  }
  const item = typeof row.item === "string" ? JSON.parse(row.item) : row.item;
  if (
    typeof item.originalQuote !== "string" ||
    !item.originalQuote.trim() ||
    !row.content.includes(item.originalQuote)
  ) {
    return null;
  }

  const verificationStatus = item.verificationStatus || "unverified";
  const formattedText = `${item.evidenceText || ""}\nTrích nguồn: ${item.originalQuote}\nĐánh giá: ${verificationStatus}; ${item.reason || ""}`;

  return {
    kind: "evidence",
    recordType: "run_evidence",
    provider: row.provider,
    runId: row.run_id,
    sourceId: row.source_version_id,
    referenceId: `${row.analysis_id}:${row.ordinal}`,
    content: formattedText,
    title: row.title,
    url: row.url,
    versionHash: hash(formattedText + row.content_hash),
    verificationStatus,
  };
}

/**
 * Chuẩn hóa một đoạn văn từ báo cáo nghiên cứu (report_versions hoặc reports legacy).
 * Luôn gắn rõ trạng thái báo cáo (draft / verified / legacy) để AI không nhầm bản nháp là đã xác minh.
 */
function buildReportContext(row) {
  const isVerifiedReport = row.status === "verified" || row.status === "final";
  return {
    kind: "source",
    recordType: "run_report",
    runId: row.run_id,
    referenceId: `${row.report_id}:${row.ordinal}`,
    content: row.passage,
    title: `Báo cáo nghiên cứu (${row.status})`,
    reportStatus: row.status,
    verificationStatus: isVerifiedReport ? "verified" : "draft",
    versionHash: hash(row.passage + row.status + row.references_json),
  };
}

/**
 * Chuẩn hóa bản đánh giá độ bao phủ và khoảng trống bằng chứng (analysis_versions).
 */
function buildAnalysisContext(row) {
  const gaps = JSON.parse(row.gaps_json || "[]").slice(0, MAX_ANALYSIS_GAPS);
  const gapSummary =
    gaps.length > 0
      ? gaps.join("; ")
      : "Chưa ghi nhận khoảng trống; điều này không chứng minh mọi kết luận đã được xác minh.";
  const content = `Mức bao phủ bằng chứng: ${row.coverage_status}. Các khoảng trống được lưu: ${gapSummary}`;

  return {
    kind: "evidence",
    recordType: "run_analysis",
    runId: row.run_id,
    referenceId: row.id,
    content,
    title: "Đánh giá và khoảng trống bằng chứng",
    verificationStatus: row.coverage_status === "sufficient" ? "verified" : "partial",
    versionHash: hash(content),
  };
}

/**
 * Lấy danh sách metadata nguồn (id, url, provider) của nghiên cứu để kiểm chứng tính hợp lệ báo cáo.
 */
async function loadSourceProvenance(runId, requestId, ownerId, connection) {
  if (runId) {
    return connection.all(
      `SELECT s.id, s.url, s.provider
       FROM source_versions s
       JOIN research_runs r ON r.id = s.run_id
       JOIN requests q ON q.id = r.request_id
       WHERE s.run_id = $1 AND q.id = $2 AND q.owner_id = $3
       LIMIT 101`,
      [runId, requestId, ownerId],
    );
  }

  return connection.all(
    `SELECT s.id, s.url, s.provider
     FROM sources s
     JOIN requests q ON q.id = s.request_id
     WHERE q.id = $1 AND q.owner_id = $2
     LIMIT 101`,
    [requestId, ownerId],
  );
}

/**
 * Kiểm tra báo cáo chỉ trích dẫn các nguồn nghiên cứu thật thuộc đúng lượt chạy.
 */
function isReportTrusted(reportRow, sourceMetadata) {
  const references = JSON.parse(reportRow.references_json || "[]");
  if (!Array.isArray(references) || references.length === 0 || references.length > MAX_TRUSTED_REPORT_REFS) {
    return false;
  }

  return references.every((ref) =>
    sourceMetadata.some(
      (source) =>
        isRealResearchSource(source) &&
        source.url === ref.url &&
        (!reportRow.run_id || source.id === ref.sourceVersionId),
    ),
  );
}

/**
 * Truy xuất các đoạn liên quan trong nguồn, bằng chứng, đánh giá khoảng trống và báo cáo
 * đã lưu của nghiên cứu đang chọn (chỉ đọc, kiểm tra chặt quyền sở hữu).
 *
 * @param {object} study - Thông tin nghiên cứu từ load().
 * @param {string} question - Câu hỏi đã neo chủ đề.
 * @param {string} ownerId - ID người dùng hiện tại.
 * @param {object} connection - Kết nối DB hoặc transaction.
 * @returns {Promise<Array<object>>} Danh sách đoạn ngữ cảnh thuộc nghiên cứu.
 */
async function retrieve(study, question, ownerId, connection = db) {
  await ownedResearch(study.id, ownerId);

  const searchTerms = expandSearchTerms(question);
  const ftsQuery = searchTerms.join(" ");
  if (!ftsQuery) {
    return [];
  }

  const sourceMetadata = await loadSourceProvenance(study.runId, study.id, ownerId, connection);

  // Trường hợp nghiên cứu legacy chưa có research_runs: chỉ tìm trong bảng reports
  if (!study.runId) {
    const legacyReportRows = await connection.all(
      `SELECT v.id AS report_id, NULL AS run_id, 'legacy' AS status,
              COALESCE(v.references_json::text, '[]') AS references_json,
              p.passage, p.ordinal
       FROM reports v
       CROSS JOIN LATERAL regexp_split_to_table(v.content, E'\\n\\s*\\n') WITH ORDINALITY p(passage, ordinal)
       JOIN requests q ON q.id = v.request_id
       WHERE q.id = $1
         AND q.owner_id = $2
         AND length(p.passage) BETWEEN $3 AND $4
         AND to_tsvector('simple', research_normalize(p.passage)) @@ research_query($5)
       LIMIT 4`,
      [study.id, ownerId, MIN_REPORT_PASSAGE_CHARS, MAX_REPORT_PASSAGE_CHARS, ftsQuery],
    );

    return legacyReportRows
      .filter((row) => isReportTrusted(row, sourceMetadata))
      .map((row) => ({
        ...buildReportContext(row),
        recordType: "legacy_report",
        requestId: study.id,
      }));
  }

  // Nạp đánh giá khoảng trống khi người dùng hỏi về độ tin cậy/thiếu sót
  // HOẶC khi nghiên cứu đang ở trạng thái partial để AI nắm rõ giới hạn bằng chứng.
  const wantsGapInfo = GAP_OR_COVERAGE_QUESTION_PATTERN.test(fold(question));
  const isPartialStudy = study.coverageStatus === "partial" || study.runStatus === "running";
  const shouldLoadAssessment = wantsGapInfo || isPartialStudy;

  const [sourceRows, evidenceRows, reportRows, assessmentRow] = await Promise.all([
    connection.all(
      `SELECT c.*, s.title, s.url, s.content_hash, s.provider, s.collected_at
       FROM source_chunks_v2 c
       JOIN source_versions s ON s.id = c.source_version_id AND s.run_id = c.run_id
       JOIN research_runs r ON r.id = c.run_id
       JOIN requests q ON q.id = r.request_id
       WHERE r.id = $1
         AND q.id = $2
         AND q.owner_id = $3
         AND to_tsvector('simple', research_normalize(c.content)) @@ research_query($4)
       ORDER BY ts_rank_cd(to_tsvector('simple', research_normalize(c.content)), research_query($4)) DESC
       LIMIT 8`,
      [study.runId, study.id, ownerId, ftsQuery],
    ),
    connection.all(
      `SELECT a.id AS analysis_id, a.run_id, e.item, e.ordinal,
              c.content, c.source_version_id, s.title, s.url, s.content_hash, s.provider
       FROM (
         SELECT * FROM analysis_versions WHERE run_id = $1 ORDER BY legacy_position DESC LIMIT 1
       ) a
       CROSS JOIN LATERAL jsonb_array_elements(a.evidence_json) WITH ORDINALITY e(item, ordinal)
       JOIN source_chunks_v2 c
         ON c.id = e.item->>'chunkId'
        AND c.run_id = a.run_id
        AND c.source_version_id = e.item->>'sourceVersionId'
       JOIN source_versions s ON s.id = c.source_version_id AND s.run_id = a.run_id
       JOIN research_runs r ON r.id = a.run_id
       JOIN requests q ON q.id = r.request_id
       WHERE q.id = $2
         AND q.owner_id = $3
         AND to_tsvector('simple', research_normalize(e.item::text)) @@ research_query($4)
       LIMIT 8`,
      [study.runId, study.id, ownerId, ftsQuery],
    ),
    connection.all(
      `SELECT v.id AS report_id, v.run_id, v.status, v.references_json, p.passage, p.ordinal
       FROM (
         SELECT * FROM report_versions WHERE run_id = $1 ORDER BY legacy_position DESC LIMIT 1
       ) v
       CROSS JOIN LATERAL regexp_split_to_table(v.content, E'\\n\\s*\\n') WITH ORDINALITY p(passage, ordinal)
       JOIN research_runs r ON r.id = v.run_id
       JOIN requests q ON q.id = r.request_id
       WHERE q.id = $2
         AND q.owner_id = $3
         AND length(p.passage) BETWEEN $4 AND $5
         AND to_tsvector('simple', research_normalize(p.passage)) @@ research_query($6)
       LIMIT 4`,
      [study.runId, study.id, ownerId, MIN_REPORT_PASSAGE_CHARS, MAX_REPORT_PASSAGE_CHARS, ftsQuery],
    ),
    shouldLoadAssessment
      ? connection.get(
          `SELECT a.id, a.run_id, a.coverage_status, a.gaps_json
           FROM analysis_versions a
           JOIN research_runs r ON r.id = a.run_id
           JOIN requests q ON q.id = r.request_id
           WHERE r.id = $1 AND q.id = $2 AND q.owner_id = $3
           ORDER BY a.legacy_position DESC
           LIMIT 1`,
          [study.runId, study.id, ownerId],
        )
      : null,
  ]);

  const allSourcesAreReal = sourceMetadata.length > 0 && sourceMetadata.every(isRealResearchSource);
  const results = [];

  if (assessmentRow && allSourcesAreReal) {
    results.push(buildAnalysisContext(assessmentRow));
  }

  // Ưu tiên bằng chứng đã trích xuất trước, tiếp theo là đoạn nguồn gốc, cuối cùng là đoạn báo cáo
  for (const row of evidenceRows) {
    const context = buildEvidenceContext(row);
    if (context) {
      results.push(context);
    }
  }
  for (const row of sourceRows) {
    const context = buildSourceContext(row);
    if (context) {
      results.push(context);
    }
  }
  for (const row of reportRows) {
    if (isReportTrusted(row, sourceMetadata)) {
      results.push(buildReportContext(row));
    }
  }

  return results.map((item) => ({ ...item, requestId: study.id }));
}

/**
 * Tách referenceId dạng "<id>:<ordinal>" thành cặp { id, ordinal } an toàn.
 */
function parseOrdinalReference(referenceId) {
  const separatorIndex = String(referenceId || "").lastIndexOf(":");
  if (separatorIndex <= 0) {
    return null;
  }
  const id = referenceId.slice(0, separatorIndex);
  const ordinal = Number(referenceId.slice(separatorIndex + 1));
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
    return null;
  }
  return { id, ordinal };
}

/**
 * Đọc lại bản ghi nguồn thật trong cùng transaction trước khi lưu trích dẫn
 * để đảm bảo dữ liệu không bị sửa đổi, xóa hoặc thay đổi quyền trong lúc AI đang trả lời.
 *
 * @param {object} citation - Trích dẫn cần xác minh lại.
 * @param {string} requestId - ID nghiên cứu của phiên chat.
 * @param {string} ownerId - ID chủ sở hữu.
 * @param {object} connection - Transaction PostgreSQL.
 * @returns {Promise<object|null>} Bản ghi ngữ cảnh còn hiệu lực hoặc null.
 */
async function resolve(citation, requestId, ownerId, connection) {
  const scopeArgs = [citation.runId, requestId, ownerId];

  if (citation.recordType === "run_analysis") {
    const row = await connection.get(
      `SELECT a.id, a.run_id, a.coverage_status, a.gaps_json
       FROM analysis_versions a
       JOIN research_runs r ON r.id = a.run_id
       JOIN requests q ON q.id = r.request_id
       WHERE r.id = $1 AND q.id = $2 AND q.owner_id = $3 AND a.id = $4`,
      [...scopeArgs, citation.referenceId],
    );
    const metadata = await loadSourceProvenance(citation.runId, requestId, ownerId, connection);
    const allReal = metadata.length > 0 && metadata.every(isRealResearchSource);
    return row && allReal ? buildAnalysisContext(row) : null;
  }

  if (citation.recordType === "run_source") {
    const row = await connection.get(
      `SELECT c.*, s.title, s.url, s.content_hash, s.provider, s.collected_at
       FROM source_chunks_v2 c
       JOIN source_versions s ON s.id = c.source_version_id AND s.run_id = c.run_id
       JOIN research_runs r ON r.id = c.run_id
       JOIN requests q ON q.id = r.request_id
       WHERE r.id = $1 AND q.id = $2 AND q.owner_id = $3 AND c.id = $4 AND s.id = $5`,
      [...scopeArgs, citation.referenceId, citation.sourceId],
    );
    return row ? buildSourceContext(row) : null;
  }

  const parsed = parseOrdinalReference(citation.referenceId);
  if (!parsed) {
    return null;
  }

  if (citation.recordType === "run_evidence") {
    const row = await connection.get(
      `SELECT a.id AS analysis_id, a.run_id, e.item, e.ordinal,
              c.content, c.source_version_id, s.title, s.url, s.content_hash, s.provider
       FROM analysis_versions a
       CROSS JOIN LATERAL jsonb_array_elements(a.evidence_json) WITH ORDINALITY e(item, ordinal)
       JOIN source_chunks_v2 c
         ON c.id = e.item->>'chunkId'
        AND c.run_id = a.run_id
        AND c.source_version_id = e.item->>'sourceVersionId'
       JOIN source_versions s ON s.id = c.source_version_id AND s.run_id = a.run_id
       JOIN research_runs r ON r.id = a.run_id
       JOIN requests q ON q.id = r.request_id
       WHERE r.id = $1 AND q.id = $2 AND q.owner_id = $3 AND a.id = $4 AND e.ordinal = $5`,
      [...scopeArgs, parsed.id, parsed.ordinal],
    );
    return row ? buildEvidenceContext(row) : null;
  }

  if (citation.recordType === "legacy_report") {
    const row = await connection.get(
      `SELECT v.id AS report_id, NULL AS run_id, 'legacy' AS status,
              COALESCE(v.references_json::text, '[]') AS references_json,
              p.passage, p.ordinal
       FROM reports v
       CROSS JOIN LATERAL regexp_split_to_table(v.content, E'\\n\\s*\\n') WITH ORDINALITY p(passage, ordinal)
       JOIN requests q ON q.id = v.request_id
       WHERE q.id = $1 AND q.owner_id = $2 AND v.id = $3 AND p.ordinal = $4`,
      [requestId, ownerId, parsed.id, parsed.ordinal],
    );
    const metadata = await loadSourceProvenance(citation.runId, requestId, ownerId, connection);
    return row && isReportTrusted(row, metadata) ? buildReportContext(row) : null;
  }

  if (citation.recordType === "run_report") {
    const row = await connection.get(
      `SELECT v.id AS report_id, v.run_id, v.status, v.references_json, p.passage, p.ordinal
       FROM report_versions v
       CROSS JOIN LATERAL regexp_split_to_table(v.content, E'\\n\\s*\\n') WITH ORDINALITY p(passage, ordinal)
       JOIN research_runs r ON r.id = v.run_id
       JOIN requests q ON q.id = r.request_id
       WHERE r.id = $1 AND q.id = $2 AND q.owner_id = $3 AND v.id = $4 AND p.ordinal = $5`,
      [...scopeArgs, parsed.id, parsed.ordinal],
    );
    const metadata = await loadSourceProvenance(citation.runId, requestId, ownerId, connection);
    return row && isReportTrusted(row, metadata) ? buildReportContext(row) : null;
  }

  return null;
}

module.exports = { guard, load, retrieve, resolve, REFUSAL };
