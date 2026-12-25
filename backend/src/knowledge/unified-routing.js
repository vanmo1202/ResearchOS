/**
 * Định tuyến và phân loại câu hỏi cho AI Research Chat (hoàn toàn tất định, không gọi AI).
 *
 * Nhiệm vụ chính:
 * - Chuẩn hóa văn bản tiếng Việt/tiếng Anh (bỏ dấu, chữ thường) để so khớp ý định ổn định.
 * - Nhận diện câu hỏi tiếp nối (follow-up), câu hỏi cần nguồn web/thời sự và câu hỏi chỉ dùng PDF.
 * - Phân loại mục đích câu hỏi (đơn giản, lý thuyết, bài tập, so sánh, lập trình, phân tích)
 *   để hệ thống tự động chọn định dạng trình bày phù hợp mà không tốn thêm lượt gọi Gemini.
 * - Tuyệt đối không đưa nội dung tài liệu PDF riêng tư vào truy vấn tìm kiếm Internet.
 */

// Các mẫu nhận diện câu hỏi tiếp nối (phụ thuộc ngữ cảnh lượt trước)
const FOLLOWUP_PATTERN =
  /^(noi (ro|chi tiet)|chi tiet hon|tiep tuc|tom tat lai|giai thich them|giai thich ro|cho (toi )?vi du|con |vay |the con|buoc tiep theo|tai sao lai|so sanh them|no |chung |why|what about|tell me more|continue|elaborate|give (me )?an example)/;

// Các mẫu nhận diện nhu cầu dữ liệu mới/thời sự (bắt buộc bỏ qua cache cũ)
const FRESH_WEB_PATTERN =
  /moi nhat|hien nay|hien tai|hom nay|gan day|cap nhat|latest|current|today|recent|\b20\d{2}\b|\b(ceo|president|exchange rate|weather|stock price)\b|gia (vang|co phieu|bitcoin)|gia .{0,50}(bao nhieu|hien)|thoi tiet|ty gia|tong thong|thu tuong/;

// Các mẫu người dùng chủ động yêu cầu tìm thêm nguồn trên Internet
const EXPLICIT_WEB_SEARCH_PATTERN =
  /tim (kiem )?(them )?(nguon|tren)|nguon bo sung|nguon (web|internet)|\b(search for|search the web|browse|find (additional )?sources|internet sources)\b|^(search|tim kiem)\b/;

// Các mẫu yêu cầu kiểm chứng hoặc dẫn nguồn trích dẫn
const VERIFICATION_WEB_PATTERN = /kiem chung|xac minh|dan nguon|\b(cite sources|verify|citations)\b/;

// Các mẫu nhắc trực tiếp đến tài liệu PDF hoặc tệp đính kèm
const DOCUMENT_INTENT_PATTERN = /\b(pdf|tai lieu|tep|file|document|attachment)\b/;

// Các mẫu yêu cầu CHỈ dùng tài liệu nội bộ hoặc cấm tìm Internet
const ONLY_DOCUMENTS_PATTERN =
  /(?:chi|chi duoc|only|solely|exclusively).{0,35}(?:pdf|tai lieu|tep|file|document)|(?:khong|dung).{0,12}(?:tim|dung|su dung).{0,12}(?:web|internet)|do not (?:search|browse)/;

const INHERITED_ONLY_DOCUMENTS_PATTERN = /(?:chi|only|solely).{0,35}(pdf|tai lieu|file|document)/;

// Các mẫu phân loại loại câu hỏi để chọn định dạng câu trả lời phù hợp
const EXERCISE_PATTERN =
  /giai (phuong trinh|bai tap|he phuong trinh|bat phuong trinh)|bai tap|tinh (chu ky|tan so|van toc|gia toc|luc|dien tich|the tich|gia tri|tich phan|dao ham|xac suat|nang luong|cong suat|lcos)|chung minh|tim x\b|dao ham|tich phan|\b(solve|calculate|compute|derive|prove|equation|integral|derivative|formula|exercise)\b|[a-z]\s*\^\s*\d|\bx²|x\^2/;

const COMPARISON_PATTERN =
  /so sanh|khac nhau|khac biet|giong nhau|uu (va )?nhuoc diem|uu diem va han che|doi chieu|\b(compare|comparison|versus|vs\.?|difference between|pros and cons|trade-?offs?)\b/;

const PROGRAMMING_PATTERN =
  /viet (ham|code|chuong trinh|script|truy van)|lap trinh|sua loi code|debug|refactor|implement|function|algorithm|binary search|quicksort|merge sort|\b(python|javascript|typescript|java|c\+\+|sql|react|node\.?js|express|html|css|regex|api)\b/;

const THEORY_PATTERN =
  /la gi\b|khai niem|dinh nghia|nguyen ly|co che|ly thuyet|giai thich|hoat dong nhu the nao|\b(what is|define|definition|concept|principle|mechanism|theory|explain|how does|how do)\b/;

const ANALYSIS_PATTERN =
  /phan tich|danh gia|tong hop|tom tat|bang chung|ket luan|han che|rui ro|khoang trong|nguon nao|\b(analy[sz]e|evaluate|assessment|synthesi[sz]e|summari[sz]e|evidence|conclusion|limitations?|risks?|gaps?)\b/;

// Dấu tiếng Việt đặc trưng dùng để xác định ngôn ngữ câu hỏi
const VIETNAMESE_DIACRITICS_PATTERN =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

/**
 * Chuẩn hóa chuỗi về dạng chữ thường, không dấu tiếng Việt để so khớp mẫu ổn định.
 *
 * @param {string} value - Chuỗi văn bản cần chuẩn hóa.
 * @returns {string} Chuỗi không dấu, chữ thường.
 */
function fold(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/đ/gi, "d")
    .toLowerCase();
}

/**
 * Kiểm tra câu hỏi đã chuẩn hóa có phải câu hỏi tiếp nối lượt trước hay không.
 *
 * @param {string} foldedQuestion - Câu hỏi đã chạy qua hàm fold().
 * @returns {boolean} true nếu là câu hỏi tiếp nối.
 */
function followupIntent(foldedQuestion) {
  return FOLLOWUP_PATTERN.test(foldedQuestion);
}

/**
 * Kiểm tra câu hỏi có yêu cầu thông tin mới nhất / thời sự cần bỏ qua cache hay không.
 *
 * @param {string} foldedQuestion - Câu hỏi đã bỏ dấu.
 * @returns {boolean} true nếu cần dữ liệu cập nhật thời gian thực.
 */
function hasFreshWebIntent(foldedQuestion) {
  return FRESH_WEB_PATTERN.test(foldedQuestion);
}

/**
 * Kiểm tra người dùng có chủ động yêu cầu tìm thêm nguồn trên Internet hay không.
 *
 * @param {string} foldedQuestion - Câu hỏi đã bỏ dấu.
 * @returns {boolean} true nếu người dùng yêu cầu tìm kiếm web tường minh.
 */
function hasExplicitWebSearchIntent(foldedQuestion) {
  return EXPLICIT_WEB_SEARCH_PATTERN.test(foldedQuestion);
}

/**
 * Kiểm tra câu hỏi có nhu cầu tìm kiếm hoặc kiểm chứng qua Internet nói chung hay không.
 *
 * @param {string} foldedQuestion - Câu hỏi đã bỏ dấu.
 * @returns {boolean} true nếu câu hỏi hướng đến nguồn web.
 */
function hasWebIntent(foldedQuestion) {
  return (
    FRESH_WEB_PATTERN.test(foldedQuestion) ||
    EXPLICIT_WEB_SEARCH_PATTERN.test(foldedQuestion) ||
    VERIFICATION_WEB_PATTERN.test(foldedQuestion)
  );
}

/**
 * Kiểm tra câu hỏi có nhắc đến tài liệu PDF hoặc tệp đính kèm hay không.
 *
 * @param {string} foldedQuestion - Câu hỏi đã bỏ dấu.
 * @returns {boolean} true nếu liên quan đến PDF/tài liệu đính kèm.
 */
function hasDocumentIntent(foldedQuestion) {
  return DOCUMENT_INTENT_PATTERN.test(foldedQuestion);
}

/**
 * Kiểm tra người dùng có đặt ràng buộc chỉ sử dụng tài liệu nội bộ / cấm tìm web hay không.
 *
 * @param {string} foldedQuestion - Câu hỏi đã bỏ dấu.
 * @returns {boolean} true nếu chỉ được dùng tài liệu nội bộ.
 */
function hasOnlyDocumentConstraint(foldedQuestion) {
  return ONLY_DOCUMENTS_PATTERN.test(foldedQuestion);
}

/**
 * Tìm câu hỏi chủ đề gần nhất trong lịch sử hội thoại để nối ngữ cảnh cho câu hỏi tiếp nối.
 * Ưu tiên câu hỏi đã được hệ thống giải nghĩa ở lượt assistant gần nhất,
 * sau đó mới tìm câu hỏi gốc không phải follow-up của user.
 *
 * @param {Array<object>} history - Lịch sử tin nhắn đã hoàn tất.
 * @returns {string} Nội dung câu hỏi chủ đề gần nhất, hoặc chuỗi rỗng.
 */
function subject(history) {
  const safeHistory = Array.isArray(history) ? history : [];
  const lastAssistant = safeHistory.filter((message) => message.role === "assistant").at(-1);
  if (lastAssistant?.research?.question) {
    return lastAssistant.research.question;
  }

  const userMessages = safeHistory.filter((message) => message.role === "user");
  const lastStandaloneUser = userMessages
    .filter((message) => !followupIntent(fold(message.content)))
    .at(-1);
  if (lastStandaloneUser?.content) {
    return lastStandaloneUser.content;
  }

  const lastUser = userMessages.at(-1);
  return lastUser?.content || "";
}

/**
 * Phân loại dạng câu hỏi và ngôn ngữ để hệ thống tự động chọn định dạng trình bày phù hợp.
 * Quy tắc ưu tiên: Bài tập/Toán-Lý > So sánh > Lập trình > Phân tích/Tổng hợp > Lý thuyết > Đơn giản.
 *
 * @param {string} question - Câu hỏi gốc của người dùng.
 * @param {Array<object>} history - Lịch sử hội thoại (dùng để nhận diện follow-up).
 * @returns {{ questionType: string, isVietnamese: boolean, isFollowup: boolean }}
 */
function classifyQuestion(question, history = []) {
  const rawQuestion = String(question || "").trim();
  const foldedQuestion = fold(rawQuestion);
  const isFollowup = followupIntent(foldedQuestion);

  // Xác định tiếng Việt dựa trên dấu tiếng Việt hoặc từ vựng tiếng Việt phổ biến
  const hasVietnameseWords =
    /\b(giai thich|so sanh|phan tich|tom tat|tai lieu|nghien cuu|bang chung|ket luan|vi du|chu ky|thuat toan|khai niem|nguon|la gi|nhu the nao|tai sao)\b/.test(
      foldedQuestion,
    );
  const isVietnamese = VIETNAMESE_DIACRITICS_PATTERN.test(rawQuestion) || hasVietnameseWords;

  // Nếu là câu hỏi tiếp nối ngắn, xét thêm ngữ cảnh câu hỏi chủ đề trước đó để giữ đúng dạng
  const classificationText = isFollowup
    ? `${foldedQuestion} ${fold(subject(history)).slice(0, 200)}`
    : foldedQuestion;

  let questionType = "simple";
  if (EXERCISE_PATTERN.test(classificationText)) {
    questionType = "exercise";
  } else if (COMPARISON_PATTERN.test(classificationText)) {
    questionType = "comparison";
  } else if (PROGRAMMING_PATTERN.test(classificationText)) {
    questionType = "programming";
  } else if (ANALYSIS_PATTERN.test(classificationText)) {
    questionType = "analysis";
  } else if (THEORY_PATTERN.test(classificationText)) {
    questionType = "theory";
  }

  return {
    questionType,
    isVietnamese,
    isFollowup,
  };
}

/**
 * Tạo hướng dẫn trình bày ngắn gọn cho Gemini theo từng loại câu hỏi.
 * Mục tiêu: nâng cao chất lượng câu trả lời nhưng chỉ thêm rất ít token vào prompt.
 *
 * @param {string} questionType - Loại câu hỏi từ classifyQuestion().
 * @returns {string} Câu hướng dẫn định dạng ngắn.
 */
function buildFormatGuidance(questionType) {
  if (questionType === "exercise") {
    return "Định dạng bài tập/Toán-Lý: nêu công thức bằng LaTeX chuẩn ($...$ hoặc $$...$$), giải rõ từng bước và kết luận cuối cùng.";
  }
  if (questionType === "comparison") {
    return "Định dạng so sánh: nêu tiêu chí rõ ràng, dùng bảng Markdown nếu có nhiều đối tượng/tiêu chí và tóm tắt điểm khác biệt chính.";
  }
  if (questionType === "programming") {
    return "Định dạng lập trình: cung cấp code rõ ràng, dễ hiểu trong khối mã và giải thích ngắn gọn cách hoạt động.";
  }
  if (questionType === "theory") {
    return "Định dạng lý thuyết: trình bày mạch lạc theo từng ý chính (khái niệm, nguyên lý, ví dụ minh họa khi phù hợp).";
  }
  if (questionType === "analysis") {
    return "Định dạng nghiên cứu/phân tích: trình bày theo cấu trúc luận điểm, bằng chứng cụ thể và trích dẫn nguồn tương ứng.";
  }
  return "Định dạng câu hỏi đơn giản: trả lời trực tiếp, rõ ràng, ngắn gọn đúng trọng tâm.";
}

/**
 * Định tuyến sơ bộ cho một lượt chat dựa trên ý định câu hỏi, ngữ cảnh cục bộ
 * và cấu hình phiên (auto_research, internet_enabled).
 *
 * Lưu ý bảo mật:
 * - Nếu người dùng yêu cầu chỉ dùng PDF hoặc tắt auto_research, hệ thống tuyệt đối không tìm web.
 * - Các chiến lược trả về nội bộ (DIRECT / DOCUMENT_RAG / WEB_SEARCH / HYBRID) sau đó sẽ được
 *   chat.js ánh xạ sang 4 chiến lược chuẩn của hệ thống:
 *   RESEARCH_RAG, DOCUMENT_RAG, RESEARCH_WEB_SEARCH, RESEARCH_EXPLANATION.
 *
 * @param {string} question - Câu hỏi gốc của người dùng.
 * @param {object} session - Bản ghi chat_sessions hiện tại.
 * @param {Array<object>} local - Danh sách đoạn ngữ cảnh nội bộ đã truy xuất.
 * @param {Array<object>} history - Lịch sử tin nhắn trước đó của phiên.
 * @returns {object} Kết quả định tuyến gồm strategy, blockedWeb, onlyDocuments và metadata phân loại.
 */
function route(question, session, local = [], history = []) {
  const foldedQuestion = fold(question);
  const previousSubject = fold(subject(history));
  const isFollowup = followupIntent(foldedQuestion);
  const classification = classifyQuestion(question, history);

  // Kiểm tra ràng buộc chỉ dùng tài liệu (trực tiếp hoặc kế thừa từ lượt trước)
  const explicitOnlyDocuments = hasOnlyDocumentConstraint(foldedQuestion);
  const lastAssistant = history.filter((message) => message.role === "assistant").at(-1);
  const inheritedOnlyDocuments =
    isFollowup &&
    Boolean(
      lastAssistant?.research?.onlyDocuments ||
        INHERITED_ONLY_DOCUMENTS_PATTERN.test(previousSubject),
    );
  const onlyDocuments = explicitOnlyDocuments || inheritedOnlyDocuments;

  // Xác định nhu cầu dùng tài liệu PDF và nhu cầu tìm kiếm Internet
  const wantsDocumentContext =
    onlyDocuments ||
    hasDocumentIntent(foldedQuestion) ||
    (isFollowup && hasDocumentIntent(previousSubject));

  const wantsFreshWeb =
    hasFreshWebIntent(foldedQuestion) || (isFollowup && hasFreshWebIntent(previousSubject));
  const explicitWebSearch =
    hasExplicitWebSearchIntent(foldedQuestion) ||
    (isFollowup && hasExplicitWebSearchIntent(previousSubject));
  const verificationWeb =
    VERIFICATION_WEB_PATTERN.test(foldedQuestion) ||
    (isFollowup && VERIFICATION_WEB_PATTERN.test(previousSubject));
  const detectedWebIntent = hasWebIntent(foldedQuestion) || (isFollowup && hasWebIntent(previousSubject));

  const isPrivateMode = !session.auto_research;
  const wantsWeb = detectedWebIntent && !onlyDocuments && !isPrivateMode;
  const hasDocumentChunks = local.some((chunk) => chunk.kind === "document");
  const useDocuments = wantsDocumentContext || hasDocumentChunks;

  // Chọn chiến lược bằng cấu trúc if/else rõ ràng, dễ đọc
  let strategy = "DIRECT";
  if (isPrivateMode) {
    strategy = "DOCUMENT_RAG";
  } else if (wantsWeb) {
    if (useDocuments) {
      strategy = "HYBRID";
    } else {
      strategy = "WEB_SEARCH";
    }
  } else if (useDocuments) {
    strategy = "DOCUMENT_RAG";
  }

  return {
    strategy,
    blockedWeb: wantsWeb && !session.internet_enabled,
    onlyDocuments,
    questionType: classification.questionType,
    isVietnamese: classification.isVietnamese,
    isFollowup: classification.isFollowup,
    wantsFreshWeb,
    explicitWebSearch,
    verificationWeb,
  };
}

module.exports = {
  route,
  fold,
  followupIntent,
  subject,
  classifyQuestion,
  buildFormatGuidance,
  hasFreshWebIntent,
  hasExplicitWebSearchIntent,
  hasOnlyDocumentConstraint,
};
