const { renderPdf } = require("./report-pdf.service");
const { parseMathMarkdown } = require("./report-math.service");
const { renderDocx } = require("./report-docx.service");
const reportService = require("./report.service");
const requestModel = require("../models/request.model");
const sourceModel = require("../models/source.model");

const EXPORT_MIME_TYPES = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
};
const VALID_REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;
const REFERENCES_HEADING_PATTERN = /^(?:\d+[.)]?\s*)?(?:tài liệu tham khảo|references)\s*$/i;

/**
 * Tạo đối tượng lỗi HTTP kèm mã trạng thái.
 */
function createHttpError(message, status) {
  return Object.assign(new Error(message), { status });
}

/**
 * Chỉ chấp nhận liên kết http/https hợp lệ để gắn vào tài liệu Word/PDF.
 *
 * @param {string} value URL cần kiểm tra.
 * @returns {string|null} URL chuẩn hoặc null nếu không an toàn.
 */
function safeUrl(value) {
  try {
    const parsedUrl = new URL(value);
    if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
      return parsedUrl.href;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Chuẩn hóa chuỗi xuống dòng bị escape ("\\n##") trong một số báo cáo mô phỏng cũ.
 *
 * @param {string} content Nội dung Markdown gốc.
 * @returns {string} Nội dung Markdown đã chuẩn hóa xuống dòng.
 */
function markdownText(content) {
  if (!content.includes("\n") && content.includes("\\n##")) {
    return content.replace(/\\n/g, "\n");
  }
  return content;
}

/**
 * Chuyển các token nội tuyến (đậm, nghiêng, liên kết, xuống dòng) của Marked thành mảng runs phẳng.
 */
function inlineTokensToRuns(tokens = [], style = {}) {
  return tokens.flatMap((token) => {
    if (token.type === "strong") {
      return inlineTokensToRuns(token.tokens, { ...style, bold: true });
    }
    if (token.type === "em") {
      return inlineTokensToRuns(token.tokens, { ...style, italics: true });
    }
    if (token.type === "link") {
      return inlineTokensToRuns(token.tokens, { ...style, url: safeUrl(token.href) });
    }
    if (token.type === "br") {
      return [{ text: "\n", ...style }];
    }
    if (token.type === "image") {
      return [{ text: token.text || "", ...style }];
    }
    if (token.tokens) {
      return inlineTokensToRuns(token.tokens, style);
    }
    return [{ text: token.text || token.raw || "", ...style }];
  });
}

/**
 * Chuyển danh sách token khối (heading, list, blockquote, table, code...) của Marked
 * thành cấu trúc blocks dùng chung cho trình xuất tài liệu.
 *
 * @param {Array<object>} tokens Mảng token từ marked.lexer.
 * @param {object} [options={}] Tùy chọn kế thừa (indent, quote...).
 * @returns {Array<object>} Mảng block đã chuẩn hóa.
 */
function blocks(tokens, options = {}) {
  return tokens.flatMap((token) => {
    if (token.type === "space" || token.type === "def") {
      return [];
    }
    if (token.type === "heading") {
      return [{ ...options, level: token.depth, runs: inlineTokensToRuns(token.tokens) }];
    }
    if (token.type === "list") {
      return token.items.flatMap((item, index) => {
        const itemBlocks = blocks(item.tokens, {
          ...options,
          indent: (options.indent || 0) + 1,
        });
        if (itemBlocks[0]) {
          const prefix = token.ordered ? `${Number(token.start || 1) + index}. ` : "• ";
          itemBlocks[0].prefix = prefix;
        }
        return itemBlocks;
      });
    }
    if (token.type === "blockquote") {
      return blocks(token.tokens, { ...options, quote: true });
    }
    if (token.type === "table") {
      const readCell = (cell) => {
        const cellTokens = cell.tokens?.length
          ? cell.tokens
          : [{ type: "text", text: cell.text || "" }];
        return inlineTokensToRuns(cellTokens);
      };
      const header = token.header.map(readCell);
      const rows = token.rows.map((row) => row.map(readCell));

      // Giữ dạng văn bản nối cho tương thích ngược, đồng thời đính kèm cấu trúc bảng cho DOCX/PDF.
      return [
        {
          ...options,
          table: { header, rows },
          runs: [{ text: token.header.map((cell) => cell.text).join(" | "), bold: true }],
        },
        ...token.rows.map((row) => ({
          ...options,
          tableContinuation: true,
          runs: [{ text: row.map((cell) => cell.text).join(" | ") }],
        })),
      ];
    }
    if (token.type === "hr") {
      return [{ runs: [{ text: "────────" }] }];
    }
    if (token.type === "code") {
      return [{ ...options, code: true, runs: [{ text: token.text }] }];
    }

    const runs = token.tokens
      ? inlineTokensToRuns(token.tokens)
      : [{ text: token.text || token.raw || "" }];
    return [{ ...options, runs }];
  });
}

/**
 * Tách bỏ tiêu đề lặp lại ở đầu bài và mục "Tài liệu tham khảo" (sẽ được dựng riêng ở cuối file).
 */
function extractBodyTokens(tokens, reportTitle) {
  let referencesHeadingDepth = null;
  return tokens.filter((token, index) => {
    if (index === 0 && token.type === "heading" && token.text === reportTitle) {
      return false;
    }
    if (token.type === "heading" && REFERENCES_HEADING_PATTERN.test(token.text)) {
      referencesHeadingDepth = token.depth;
      return false;
    }
    if (referencesHeadingDepth && token.type === "heading" && token.depth <= referencesHeadingDepth) {
      referencesHeadingDepth = null;
    }
    return !referencesHeadingDepth;
  });
}

/**
 * Đọc báo cáo đã lưu, ghép tiêu đề tiếng Việt của nguồn tham khảo và tách phần thân
 * (có xử lý công thức toán LaTeX) để chuyển cho renderer Word hoặc PDF.
 *
 * @param {string} requestId Mã yêu cầu nghiên cứu.
 * @returns {Promise<object>} Gói dữ liệu đầy đủ để xuất file.
 */
async function loadExportData(requestId) {
  if (!VALID_REQUEST_ID_PATTERN.test(requestId)) {
    throw createHttpError("Mã nghiên cứu không hợp lệ.", 400);
  }

  const request = await requestModel.findById(requestId);
  if (!request) {
    throw createHttpError("Không tìm thấy nghiên cứu.", 404);
  }

  const report = await reportService.getReport(requestId);
  if (!report) {
    throw createHttpError("Không tìm thấy báo cáo đã lưu.", 404);
  }

  const originalSources = await sourceModel.getSourcesByRequestId(requestId);
  const references = report.references
    .filter((reference) => safeUrl(reference.url))
    .map((reference) => {
      const matchedSource = originalSources.find((item) => item.url === reference.url);
      let resolvedTitle = reference.title || "Nguồn tài liệu";
      if (matchedSource) {
        resolvedTitle =
          matchedSource.titleVi ||
          matchedSource.displayTitle ||
          (matchedSource.sourceLanguage === "vi" ? matchedSource.title : null) ||
          "Nguồn tài liệu";
      }
      // Giữ nguyên nhãn trích dẫn [1], [2]... và URL gốc đã lưu.
      return { ...reference, title: resolvedTitle };
    });

  const { lexer } = await import("marked");
  const markdownTokens = lexer(markdownText(report.content));
  const bodyTokens = extractBodyTokens(markdownTokens, report.title);

  const hasTimezoneSuffix = /[zZ]|[+]\d{2}:\d{2}$/.test(report.createdAt);
  const isoTimestamp = report.createdAt.replace(" ", "T") + (hasTimezoneSuffix ? "" : "Z");
  const createdDateText = new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(new Date(isoTimestamp));

  const shortSafeId = requestId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8);

  return {
    report,
    request,
    references,
    body: await parseMathMarkdown(bodyTokens.map((token) => token.raw).join("")),
    created: createdDateText,
    filename: `Bao_cao_nghien_cuu_${shortSafeId}`,
  };
}

/**
 * Xuất báo cáo của một nghiên cứu ra bộ đệm nhị phân theo định dạng Word (.docx) hoặc PDF (.pdf).
 *
 * @param {string} requestId Mã yêu cầu nghiên cứu.
 * @param {"docx"|"pdf"} format Định dạng file đầu ra.
 * @returns {Promise<{buffer: Buffer, filename: string, mime: string}>}
 */
async function exportReport(requestId, format) {
  const exportData = await loadExportData(requestId);
  const fileBuffer =
    format === "docx" ? await renderDocx(exportData) : await renderPdf(exportData);

  return {
    buffer: fileBuffer,
    filename: `${exportData.filename}.${format}`,
    mime: EXPORT_MIME_TYPES[format],
  };
}

module.exports = { exportReport, markdownText, renderDocx, renderPdf, blocks };
