// Cổng lọc mức độ liên quan theo từ vựng mang tính tất định:
// không gọi AI, không dùng danh sách đen tên miền và không phụ thuộc trạng thái ngoài.
// Bảng từ đồng nghĩa giúp gom các thuật ngữ tương đương Việt - Anh về cùng một khái niệm chuẩn.
const CONCEPT_ALIASES = [
  [
    "algorithmcomplexity",
    [
      "do phuc tap thuat toan",
      "do phuc tap giai thuat",
      "algorithmic complexity",
      "algorithm complexity",
      "computational complexity",
      "algorithm analysis",
      "phan tich thuat toan",
    ],
  ],
  ["timecomplexity", ["do phuc tap thoi gian", "time complexity"]],
  ["spacecomplexity", ["do phuc tap khong gian", "space complexity"]],
  ["bigo", ["big o notation", "big o", "ky hieu o lon"]],
  ["algorithm", ["thuat toan", "giai thuat", "algorithms"]],
  [
    "springmass",
    [
      "con lac lo xo",
      "mass spring system",
      "spring mass system",
      "mass spring",
      "spring mass",
      "spring oscillator",
      "spring pendulum",
    ],
  ],
  [
    "harmonicmotion",
    [
      "dao dong dieu hoa",
      "simple harmonic motion",
      "harmonic oscillations",
      "harmonic oscillation",
      "harmonic motion",
    ],
  ],
  [
    "mechanicaloscillation",
    ["dao dong co hoc", "mechanical oscillations", "mechanical oscillation"],
  ],
  ["pendulum", ["con lac", "pendulums"]],
  ["spring", ["lo xo", "springs"]],
  ["physics", ["vat ly", "physics"]],
  ["hookelaw", ["dinh luat hooke", "hooke s law", "hooke law"]],
  ["ai", ["tri tue nhan tao", "artificial intelligence"]],
  ["education", ["giao duc", "education"]],
  ["university", ["dai hoc", "higher education", "universities"]],
  ["inventory", ["ton kho", "inventory"]],
  ["questionanswering", ["hoi dap", "question answering"]],
  ["document", ["tai lieu", "documents"]],
  ["database", ["co so du lieu", "databases"]],
  ["machinelearning", ["hoc may", "machine learning"]],
  ["retrieval", ["truy xuat", "retrieval"]],
  ["climatechange", ["bien doi khi hau", "climate change"]],
  ["renewableenergy", ["nang luong tai tao", "renewable energy"]],
  ["carbonpricing", ["thue carbon", "thue cac bon", "carbon tax", "carbon pricing"]],
  ["vietnam", ["viet nam", "vietnam"]],
  ["china", ["trung quoc", "china"]],
  ["programming", ["lap trinh", "programming"]],
  ["frenchrevolution", ["cach mang phap", "french revolution"]],
  ["history", ["lich su", "history"]],
  ["inflation", ["lam phat", "inflation"]],
  ["monetarypolicy", ["chinh sach tien te", "monetary policy"]],
  ["stockmarket", ["thi truong chung khoan", "chung khoan", "stock market", "stock prices"]],
  ["crudeoil", ["dau tho", "crude oil", "wti", "brent"]],
  ["foreignexchange", ["ngoai hoi", "foreign exchange", "eur usd"]],
];

// Từ hư và từ chung chung về nghiên cứu không dùng làm mỏ neo chủ đề (giữ lại số và từ chủ đề 2 ký tự).
const STOP_WORDS = new Set(
  (
    "the a an and or for of to in on with from by is are as at this that these those " +
    "it has have was were be been updated text snippet title how what which why when where do does can should original research study studies source sources web content article original information public useful topic goal scope " +
    "nghien cuu nguon noi dung bai viet thong tin cong khai chu de muc tieu pham vi tim hieu kiem tra " +
    "ung dung phuong phap he thong quan ly phan tich danh gia loi ich han che co ban nang cao ly thuyet bai tap " +
    "va cua cho ve voi tu den trong cac nhung mot la bang tieng viet english vietnamese help achieve requirements benefits limitations"
  ).split(/\s+/),
);

const BROAD_CONCEPTS = new Set([
  "ai",
  "document",
  "history",
  "physics",
  "education",
  "spring",
  "pendulum",
]);

const SPECIFIC_CONCEPTS = new Set(
  CONCEPT_ALIASES.map(([concept]) => concept).filter((concept) => !BROAD_CONCEPTS.has(concept)),
);

// Quan hệ phân cấp khái niệm có hướng: khái niệm con cụ thể có thể củng cố cho câu hỏi rộng,
// nhưng khái niệm cha rộng không đủ chứng minh bằng chứng cho câu hỏi hẹp hơn.
const NARROWER_CONCEPTS = {
  algorithmcomplexity: ["timecomplexity", "spacecomplexity", "bigo"],
};

const MAX_ANCHORED_QUERY_LENGTH = 1400;
const MAX_SEARCH_TERMS = 32;
const SUBSTANTIVE_TERM_THRESHOLD = 4;

// Sắp xếp cụm từ thay thế theo độ dài giảm dần để ưu tiên khớp cụm dài trước cụm ngắn.
const ALIAS_REPLACEMENTS = CONCEPT_ALIASES.flatMap(([concept, terms]) =>
  terms.map((term) => [term, concept]),
)
  .sort((left, right) => right[0].length - left[0].length)
  .map(([phrase, concept]) => [new RegExp(`\\b${phrase}\\b`, "g"), concept]);

/**
 * Chuẩn hóa chuỗi về chữ thường không dấu tiếng Việt và gom khoảng trắng.
 *
 * @param {string} value Văn bản gốc.
 * @returns {string} Văn bản không dấu đã làm sạch ký tự đặc biệt.
 */
function fold(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Chuẩn hóa văn bản và thay thế các cụm từ đồng nghĩa Việt - Anh về mã khái niệm chuẩn.
 */
function canonical(value) {
  let normalizedText = ` ${fold(value)} `;
  for (const [phrasePattern, conceptName] of ALIAS_REPLACEMENTS) {
    normalizedText = normalizedText.replace(phrasePattern, conceptName);
  }
  return normalizedText.trim();
}

/**
 * Tách văn bản đã chuẩn hóa thành danh sách từ khóa có nghĩa (bỏ stop words).
 */
function tokenize(normalizedText) {
  return normalizedText.split(" ").filter((word) => word && !STOP_WORDS.has(word));
}

/**
 * Chuyển văn bản thô thành danh sách từ khóa chuẩn hóa theo khái niệm.
 */
function words(value) {
  return tokenize(canonical(value));
}

/**
 * Trích hồ sơ từ khóa cốt lõi (topic + scope) và từ khóa mục tiêu (goal) của đề bài nghiên cứu.
 *
 * @param {object} input Snapshot đề bài { topic, scope, goal }.
 * @returns {{core: string[], goal: string[]}}
 */
function profile(input) {
  const coreTerms = [...new Set(words(`${input.topic || ""} ${input.scope || ""}`))];
  const goalTerms = [...new Set(words(input.goal))];
  return { core: coreTerms, goal: goalTerms };
}

/**
 * Đánh giá mức độ khớp của một đoạn văn bản với hồ sơ từ khóa chủ đề.
 *
 * @param {string} text Văn bản cần kiểm tra.
 * @param {{core: string[], goal: string[]}} topicProfile Hồ sơ chủ đề từ hàm profile().
 * @returns {object} Kết quả gồm cờ relevant, danh sách từ khớp và điểm số.
 */
function match(text, topicProfile) {
  const normalizedText = canonical(text);
  const terms = tokenize(normalizedText);
  const foundTermSet = new Set(terms);

  const matchedCoreTerms = topicProfile.core.filter(
    (coreWord) =>
      foundTermSet.has(coreWord) ||
      (NARROWER_CONCEPTS[coreWord] || []).some((childConcept) => foundTermSet.has(childConcept)),
  );
  const matchedGoalTerms = topicProfile.goal.filter((goalWord) => foundTermSet.has(goalWord));

  const hasAdjacentCorePhrase = topicProfile.core.some(
    (coreWord, index) =>
      index + 1 < topicProfile.core.length &&
      ` ${normalizedText} `.includes(` ${coreWord} ${topicProfile.core[index + 1]} `),
  );
  const hasSpecificConceptMatch = matchedCoreTerms.some((term) => SPECIFIC_CONCEPTS.has(term));

  // Cần khớp cụm chủ đề, một khái niệm chuyên biệt, hoặc đủ số từ khóa độc lập.
  const requiredTermCount = Math.min(2, topicProfile.core.length);
  const hasGoalSupportForSingleBroadCore =
    topicProfile.core.length === 1 &&
    !SPECIFIC_CONCEPTS.has(topicProfile.core[0]) &&
    matchedGoalTerms.length >= 2;

  const isRelevant =
    hasGoalSupportForSingleBroadCore ||
    (matchedCoreTerms.length > 0 &&
      (hasSpecificConceptMatch ||
        hasAdjacentCorePhrase ||
        matchedCoreTerms.length >= requiredTermCount));

  const meaningfulLetterTermCount = new Set(
    terms.filter((term) => term.length >= 2 && /[\p{L}]/u.test(term)),
  ).size;

  const score = topicProfile.core.length
    ? Math.max(
        matchedCoreTerms.length / topicProfile.core.length,
        hasGoalSupportForSingleBroadCore ? 0.5 : 0,
      )
    : 0;

  return {
    relevant: isRelevant,
    matches: matchedCoreTerms,
    goalMatches: matchedGoalTerms,
    terms: meaningfulLetterTermCount,
    specific: terms.some((term) => SPECIFIC_CONCEPTS.has(term)),
    score,
  };
}

/**
 * Chấm mức độ liên quan của một nguồn tài liệu so với đề bài nghiên cứu.
 * - Ở pha "metadata": lọc sớm những nguồn chắc chắn lạc đề trước khi tải trang.
 * - Ở pha "content": đánh giá bằng nội dung đầy đủ; nội dung dài nhưng lạc đề sẽ bị loại
 *   ngay cả khi tiêu đề hoặc câu truy vấn có chứa từ khóa chủ đề.
 *
 * @param {object} input Đề bài nghiên cứu.
 * @param {object} source Bản ghi nguồn (title, snippet, content/original_content, contentVi...).
 * @param {object} [options={}] Tùy chọn phase ("content"|"metadata") và hồ sơ context tính sẵn.
 * @returns {{accepted: boolean, status: string, reason: string, score: number}}
 */
function evaluateSource(input, source, { phase = "content", context = profile(input) } = {}) {
  if (context.core.length === 0) {
    return { accepted: true, status: "uncertain", reason: "INSUFFICIENT_TOPIC_ANCHORS", score: 0 };
  }

  const title = source.title || "";
  const snippet = source.snippet || "";
  const bodyText = source.original_content ?? source.content ?? "";

  const metadataMatch = match(`${title} ${snippet}`, context);
  const queryMatch = match(source.query || "", context);
  const diagnostics = {
    queryScore: queryMatch.score,
    goalMatches: match(`${title} ${snippet} ${bodyText}`, context).goalMatches.length,
  };

  const contentMatch = match(bodyText, context);
  const translatedMatch = match(source.contentVi || source.display_content_vi || "", context);

  // Nội dung đủ dài mà không khớp chủ đề thì không thể được "cứu" bằng tiêu đề hay query.
  const isSubstantiveBody =
    contentMatch.terms >= SUBSTANTIVE_TERM_THRESHOLD || contentMatch.specific;

  if (bodyText && isSubstantiveBody && !contentMatch.relevant) {
    return {
      accepted: false,
      status: "rejected",
      reason: "CONTENT_OFF_TOPIC",
      score: contentMatch.score,
    };
  }

  if (contentMatch.relevant || translatedMatch.relevant) {
    return {
      accepted: true,
      status: "relevant",
      reason: "TOPIC_CONTENT_MATCH",
      ...diagnostics,
      score: Math.max(contentMatch.score, translatedMatch.score),
    };
  }

  if (phase === "metadata" && !bodyText) {
    // Metadata ngắn hoặc mơ hồ sẽ được cho tải nội dung thật thay vì gọi AI phân loại.
    if (
      !metadataMatch.relevant &&
      metadataMatch.specific &&
      metadataMatch.terms >= SUBSTANTIVE_TERM_THRESHOLD
    ) {
      return {
        accepted: false,
        status: "rejected",
        reason: "METADATA_OFF_TOPIC",
        score: metadataMatch.score,
      };
    }
    return {
      accepted: true,
      status: "uncertain",
      reason: "NEEDS_CONTENT",
      score: metadataMatch.score,
    };
  }

  if (metadataMatch.relevant) {
    return {
      accepted: true,
      status: "uncertain",
      reason: "METADATA_ONLY",
      score: metadataMatch.score,
    };
  }

  // Nguồn có quá ít chữ được xếp vào uncertain (chưa đủ căn cứ kết luận lạc đề),
  // nhưng khi trích bằng chứng vẫn phải có điểm chunk > 0.
  if (!isSubstantiveBody && metadataMatch.terms < SUBSTANTIVE_TERM_THRESHOLD) {
    return { accepted: true, status: "uncertain", reason: "INSUFFICIENT_SOURCE_TEXT", score: 0 };
  }

  return { accepted: false, status: "rejected", reason: "NO_TOPIC_MATCH", score: 0 };
}

/**
 * Lọc danh sách các nguồn được chấp nhận (accepted) cho đề bài nghiên cứu.
 */
function eligibleSources(input, sources) {
  const topicProfile = profile(input);
  return sources.filter((source) => evaluateSource(input, source, { context: topicProfile }).accepted);
}

/**
 * Giữ nguyên truy vấn song ngữ hợp lệ nếu đã bám chủ đề; nếu truy vấn bị trôi sang chủ đề khác
 * thì thay thế bằng truy vấn neo từ topic, scope và goal của đề bài.
 */
function anchorQuery(input, query) {
  const trimmedQuery = String(query || "").trim();
  const subjectProfile = profile({ topic: input.topic });
  const scopeProfile = profile({ topic: input.scope });

  if (subjectProfile.core.length === 0 && scopeProfile.core.length === 0) {
    return trimmedQuery;
  }

  if (match(trimmedQuery, subjectProfile).relevant) {
    if (scopeProfile.core.length === 0 || match(trimmedQuery, scopeProfile).relevant) {
      return trimmedQuery;
    }
    return `${trimmedQuery} ${input.scope}`.slice(0, MAX_ANCHORED_QUERY_LENGTH);
  }

  return [...new Set([input.topic, input.scope, input.goal].filter(Boolean))]
    .join(" ")
    .slice(0, MAX_ANCHORED_QUERY_LENGTH);
}

/**
 * Neo toàn bộ danh sách searchQueries trong kế hoạch nghiên cứu vào đúng chủ đề đề bài.
 */
function anchorPlan(input, plan) {
  const subjectProfile = profile({ topic: input.topic });
  return {
    ...plan,
    searchQueries: plan.searchQueries.map((queryItem) => {
      let anchoredText = anchorQuery(input, queryItem.query);
      const matchedQuestion = plan.researchQuestions.find(
        (question) => question.id === queryItem.questionId,
      );

      const isQueryOffTopic = !match(queryItem.query, subjectProfile).relevant;
      const isQuestionOnTopic =
        matchedQuestion && match(matchedQuestion.question, subjectProfile).relevant;

      if (isQueryOffTopic && isQuestionOnTopic) {
        anchoredText = anchorQuery(input, `${matchedQuestion.question} ${input.goal || ""}`);
      }

      return { ...queryItem, query: anchoredText };
    }),
  };
}

/**
 * Mở rộng truy vấn tìm kiếm bằng các cụm từ đồng nghĩa Việt - Anh cục bộ cho PostgreSQL FTS.
 * Việc mở rộng chỉ phục vụ tìm ứng viên; chấm điểm và kiểm chứng trích dẫn vẫn giữ nguyên chặt chẽ.
 */
function searchTerms(query) {
  const matchedConcepts = new Set(words(query));
  const expandedAliases = CONCEPT_ALIASES.filter(([concept]) => matchedConcepts.has(concept)).flatMap(
    ([, terms]) => terms,
  );
  const originalTerms =
    String(query || "")
      .normalize("NFKC")
      .match(/[\p{L}\p{N}]{2,}/gu) || [];

  return [...new Set([...expandedAliases, ...originalTerms])].slice(0, MAX_SEARCH_TERMS);
}

module.exports = {
  fold,
  canonical,
  words,
  profile,
  match,
  evaluateSource,
  eligibleSources,
  anchorQuery,
  anchorPlan,
  searchTerms,
};
