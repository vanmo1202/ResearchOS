/**
 * Cổng kiểm định chất lượng nguồn nghiên cứu (Source Quality Gate) dùng chung cho WF01 và Chat.
 *
 * Nhiệm vụ:
 * - Kiểm tra URL nghiên cứu hợp lệ (từ chối IP trực tiếp, localhost, tên miền giả lập/mock).
 * - Phát hiện trang chặn truy cập, paywall, CAPTCHA, trang lỗi 404 hoặc văn bản chủ yếu là menu/giao diện.
 * - Kiểm tra văn bản thực tế có khớp chủ đề đề bài hay không (metadata không thể cứu văn bản rỗng/lạc đề).
 * - Kiểm tra trùng lặp nguồn (`similar`) và tính truy xuất nguyên văn của bằng chứng (`traceable`).
 */

const { isIP } = require("node:net");
const relevance = require("./source-relevance.service");
const { normalizeUrl } = require("../utils/url");

const MIN_SOURCE_TEXT_LENGTH = 120;
const MIN_WORD_COUNT = 12;
const MIN_UNIQUE_WORD_COUNT = 8;
const BOILERPLATE_LABEL_MIN_HITS = 3;
const BOILERPLATE_CHAR_RATIO = 0.24;
const SIMILARITY_JACCARD_THRESHOLD = 0.86;
const MAX_TRACEABLE_QUOTE_LENGTH = 400;

const BLOCKED_HOST_PATTERN = /(^|\.)(example\.(com|org|net)|localhost|local|internal|invalid|test)$/;
const MOCK_PATH_PATTERN = /(?:^|\/)mock(?:\/|$)/i;

const ACCESS_NOTICE_PATTERN =
  /^(?:access denied|forbidden|just a moment|checking your browser|page not found|404 not found|enable javascript|please enable javascript|captcha\b|(?:please )?verify (?:that )?you are (?:a )?human|truy cập bị từ chối|không tìm thấy trang)\b/iu;

const READING_GATE_PATTERN =
  /^(?:(?:please )?(?:sign|log) in|subscribe|(?:vui lòng )?đăng nhập|đăng ký)\s+(?:to (?:continue|read|view|access|unlock)|để (?:tiếp tục|đọc|xem|truy cập))\b/iu;

const EARLY_PLACEHOLDER_PATTERN =
  /(?:access denied|checking your browser|page not found|404 not found|please enable javascript)/i;

const NAVIGATION_LABEL_PATTERN =
  /\b(?:sign in|log in|create (?:an )?account|all rights reserved|copyright|privacy policy|terms (?:of (?:service|use)|and conditions)|cookie (?:policy|preferences|settings)|skip to (?:main )?content|contact us|how youtube works|test new features|advertise|advertisement|upload|download|subscribe|share)\b/gi;

/**
 * Kiểm tra URL có phải địa chỉ web nghiên cứu công khai hợp lệ hay không
 * (loại trừ địa chỉ IP thô, localhost, tên miền test/example và đường dẫn `/mock/`).
 */
function isResearchUrl(value) {
  const normalized = normalizeUrl(value);
  if (!normalized) {
    return false;
  }
  const parsedUrl = new URL(normalized);
  const hostname = parsedUrl.hostname.replace(/^\[|\]$/g, "");

  return (
    !isIP(hostname) &&
    !BLOCKED_HOST_PATTERN.test(hostname) &&
    !MOCK_PATH_PATTERN.test(parsedUrl.pathname)
  );
}

/**
 * Kiểm tra đoạn tiêu đề hoặc văn bản mở đầu có phải thông báo chặn truy cập / yêu cầu đăng nhập không.
 *
 * @param {string} text - Tiêu đề hoặc đoạn văn cần kiểm tra.
 * @returns {"PLACEHOLDER_CONTENT" | "SOURCE_ACCESS_REQUIRED" | null}
 */
function accessIssue(text) {
  if (ACCESS_NOTICE_PATTERN.test(text)) {
    return "PLACEHOLDER_CONTENT";
  }
  if (READING_GATE_PATTERN.test(text)) {
    return "SOURCE_ACCESS_REQUIRED";
  }
  return null;
}

/**
 * Kiểm định chất lượng văn bản phẳng của nguồn:
 * phát hiện màn hình chặn bot, yêu cầu đăng nhập, văn bản chứa quá nhiều nhãn giao diện/menu,
 * hoặc nội dung quá ngắn/nghèo từ vựng không đủ làm bằng chứng nghiên cứu.
 *
 * @param {string} value - Văn bản trích xuất từ trang web.
 * @returns {string|null} Mã lý do loại bỏ (hoặc `null` nếu văn bản đạt chuẩn).
 */
function inspectText(value) {
  const body = String(value || "")
    .replace(/\s+/g, " ")
    .trim();

  const leadingIssue =
    accessIssue(body) ||
    (EARLY_PLACEHOLDER_PATTERN.test(body.slice(0, 120)) ? "PLACEHOLDER_CONTENT" : null);
  if (leadingIssue) {
    return leadingIssue;
  }

  // Tính tỷ lệ ký tự thuộc các nhãn điều hướng/chân trang để phát hiện vỏ giao diện
  const navigationMatches = [...body.matchAll(NAVIGATION_LABEL_PATTERN)];
  const navigationCharCount = navigationMatches.reduce((total, [label]) => total + label.length, 0);
  if (
    navigationMatches.length >= BOILERPLATE_LABEL_MIN_HITS &&
    navigationCharCount >= body.length * BOILERPLATE_CHAR_RATIO
  ) {
    return "BOILERPLATE_CONTENT";
  }

  if (body.length < MIN_SOURCE_TEXT_LENGTH) {
    return "INSUFFICIENT_SOURCE_TEXT";
  }

  const words = body.toLowerCase().match(/\p{L}{2,}/gu) || [];
  if (words.length < MIN_WORD_COUNT || new Set(words).size < MIN_UNIQUE_WORD_COUNT) {
    return "INSUFFICIENT_RESEARCH_PROSE";
  }

  return null;
}

/**
 * Đánh giá một nguồn có đạt cả chất lượng văn bản lẫn mức liên quan chủ đề với đề bài nghiên cứu không.
 * Metadata không thể hợp thức hóa một trang rỗng hoặc lạc đề.
 */
function acceptContent(input, source) {
  const body = source.original_content ?? source.content ?? "";
  const qualityIssue = source.contentIssue || inspectText(body);
  if (qualityIssue) {
    return { accepted: false, reason: qualityIssue };
  }

  const relevanceResult = relevance.evaluateSource(input, { content: body });
  const isRelevant = relevanceResult.accepted && relevanceResult.status === "relevant";
  return { ...relevanceResult, accepted: isRelevant };
}

/**
 * Kiểm tra nguồn đủ toàn bộ điều kiện tham gia phân tích bằng chứng:
 * đến từ Tavily, URL nghiên cứu hợp lệ và nội dung đạt chuẩn `acceptContent`.
 */
function isEligibleSource(input, source) {
  return (
    source.provider === "tavily" &&
    isResearchUrl(source.url) &&
    acceptContent(input, source).accepted
  );
}

/**
 * Kiểm tra hai đoạn văn bản nguồn có quá giống nhau (> 86% Jaccard trên các từ > 3 ký tự) không.
 */
function similar(textA, textB) {
  const extractTerms = (value) =>
    new Set(
      relevance
        .fold(value)
        .split(" ")
        .filter((word) => word.length > 3),
    );

  const termsA = extractTerms(textA);
  const termsB = extractTerms(textB);
  if (termsA.size === 0 || termsB.size === 0) {
    return false;
  }

  let commonCount = 0;
  for (const term of termsA) {
    if (termsB.has(term)) {
      commonCount += 1;
    }
  }

  const unionSize = termsA.size + termsB.size - commonCount;
  return commonCount / unionSize > SIMILARITY_JACCARD_THRESHOLD;
}

/**
 * Xác minh một mục bằng chứng có thể truy ngược nguyên văn về đúng chunk và đúng nguồn đủ điều kiện
 * trong cùng lượt chạy (`runId`) hay không.
 */
function traceable(evidence, runContext) {
  const source = runContext.sources.find((item) => item.id === evidence.sourceVersionId);
  const chunk = runContext.chunks.find(
    (item) => item.id === evidence.chunkId && item.source_version_id === evidence.sourceVersionId,
  );

  return Boolean(
    source &&
      isEligibleSource(runContext.input, source) &&
      chunk &&
      evidence.runId === runContext.run.id &&
      typeof evidence.originalQuote === "string" &&
      evidence.originalQuote.trim() &&
      evidence.originalQuote.length <= MAX_TRACEABLE_QUOTE_LENGTH &&
      chunk.content.includes(evidence.originalQuote) &&
      source.original_content.includes(evidence.originalQuote),
  );
}

module.exports = {
  isResearchUrl,
  accessIssue,
  inspectText,
  acceptContent,
  isEligibleSource,
  similar,
  traceable,
};
