// Ảnh công thức toán học được tạo cục bộ bằng MathJax + Sharp, không thực thi TeX bên ngoài hay gọi mạng.
const { mathjax } = require("mathjax-full/js/mathjax.js");
const { TeX } = require("mathjax-full/js/input/tex.js");
const { SVG } = require("mathjax-full/js/output/svg.js");
const { liteAdaptor } = require("mathjax-full/js/adaptors/liteAdaptor.js");
const { RegisterHTMLHandler } = require("mathjax-full/js/handlers/html.js");
require("mathjax-full/js/input/tex/ams/AmsConfiguration.js");
const sharp = require("sharp");

const MAX_LATEX_LENGTH = 8000;
const MAX_SVG_VIEWBOX_WIDTH = 1000000;
const MAX_SVG_VIEWBOX_HEIGHT = 200000;
const BODY_FONT_PT = 13;
const MAX_FORMULA_WIDTH_PT = 440;
const MAX_FORMULA_HEIGHT_PT = 580;
const PIXELS_PER_POINT = 4;

// Chặn các lệnh TeX có thể chèn URL, HTML, nạp tệp ngoài hoặc định nghĩa macro có trạng thái.
const FORBIDDEN_TEX_COMMANDS_PATTERN =
  /\\(?:href|url|includegraphics|html\w*|style|class|cssId|require|input|include|def|gdef|edef|xdef|let|newcommand|renewcommand|providecommand|csname)\b/;

const INVALID_FORMULA_FALLBACK_TEXT = "[Công thức không hợp lệ hoặc không được hỗ trợ]";

const liteHtmlAdaptor = liteAdaptor();
RegisterHTMLHandler(liteHtmlAdaptor);

/**
 * Kiểm tra đường dẫn có phải http/https an toàn không chứa thông tin đăng nhập.
 */
function parseSafeHttpUrl(rawUrl) {
  try {
    const parsedUrl = new URL(rawUrl);
    const isHttp = parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:";
    if (isHttp && !parsedUrl.username && !parsedUrl.password) {
      return parsedUrl.href;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Chuyển đổi một biểu thức LaTeX thành ảnh PNG cục bộ (dùng để nhúng vào PDF và DOCX).
 * Mỗi lần gọi dùng một thực thể TeX độc lập để cách ly hoàn toàn trạng thái macro.
 *
 * @param {string} latexSource Chuỗi công thức LaTeX.
 * @param {boolean} isDisplayMode True nếu là công thức khối ($$...$$), false nếu nội tuyến ($...$).
 * @returns {Promise<{buffer: Buffer, width: number, height: number, source: string, display: boolean}|null>}
 */
async function formulaImage(latexSource, isDisplayMode) {
  if (latexSource.length > MAX_LATEX_LENGTH || FORBIDDEN_TEX_COMMANDS_PATTERN.test(latexSource)) {
    return null;
  }

  try {
    const texInput = new TeX({
      packages: ["base", "ams"],
      maxBuffer: 16000,
      maxMacros: 500,
    });
    const mathDocument = mathjax.document("", {
      InputJax: texInput,
      OutputJax: new SVG({ fontCache: "none" }),
    });

    const convertedNode = mathDocument.convert(latexSource, {
      display: isDisplayMode,
      em: 16,
      ex: 8,
      containerWidth: 650,
    });

    const svgMarkup = liteHtmlAdaptor.outerHTML(liteHtmlAdaptor.firstChild(convertedNode));
    if (/data-mjx-error/.test(svgMarkup)) {
      return null;
    }

    const viewBoxMatch = svgMarkup.match(/viewBox="[^"]*? ([\d.]+) ([\d.]+)"/);
    const svgWidth = Number(viewBoxMatch?.[1]);
    const svgHeight = Number(viewBoxMatch?.[2]);
    const hasInvalidDimensions =
      !(svgWidth > 0 && svgHeight > 0) ||
      svgWidth > MAX_SVG_VIEWBOX_WIDTH ||
      svgHeight > MAX_SVG_VIEWBOX_HEIGHT;

    if (hasInvalidDimensions) {
      return null;
    }

    // Quy đổi đơn vị SVG (1000 đơn vị / em) sang point (13pt) và mật độ điểm ảnh cao (~288 DPI).
    const rawPointsWidth = (svgWidth / 1000) * BODY_FONT_PT;
    const rawPointsHeight = (svgHeight / 1000) * BODY_FONT_PT;
    const fitScale = Math.min(
      1,
      MAX_FORMULA_WIDTH_PT / rawPointsWidth,
      MAX_FORMULA_HEIGHT_PT / rawPointsHeight,
    );
    const pointWidth = rawPointsWidth * fitScale;
    const pointHeight = rawPointsHeight * fitScale;
    const pixelWidth = Math.max(1, Math.ceil(pointWidth * PIXELS_PER_POINT));
    const pixelHeight = Math.max(1, Math.ceil(pointHeight * PIXELS_PER_POINT));

    const sizedSvgMarkup = svgMarkup
      .replace(/width="[^"]*"/, `width="${pixelWidth}px"`)
      .replace(/height="[^"]*"/, `height="${pixelHeight}px"`);

    const pngBuffer = await sharp(Buffer.from(sizedSvgMarkup)).png().toBuffer();

    return {
      buffer: pngBuffer,
      width: pointWidth,
      height: pointHeight,
      source: latexSource,
      display: isDisplayMode,
    };
  } catch {
    return null;
  }
}

/**
 * Phân tích nội dung Markdown có công thức toán học (GFM + LaTeX) thành danh sách khối tài liệu.
 * Mỗi công thức hợp lệ được chuyển sang ảnh PNG nội bộ; công thức lỗi sẽ hiển thị văn bản thay thế.
 *
 * @param {string} markdownSource Nội dung Markdown phần thân báo cáo.
 * @returns {Promise<Array<object>>} Mảng khối cấu trúc để truyền vào renderPdf hoặc renderDocx.
 */
async function parseMathMarkdown(markdownSource) {
  const [
    { unified },
    { default: remarkParse },
    { default: remarkGfm },
    { default: remarkMath },
    { normalizeMath },
  ] = await Promise.all([
    import("unified"),
    import("remark-parse"),
    import("remark-gfm"),
    import("remark-math"),
    import("../utils/normalizeMath.mjs"),
  ]);

  const markdownParser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
  const syntaxTree = markdownParser.parse(normalizeMath(markdownSource));

  // Bộ nhớ đệm theo phạm vi một tài liệu xuất để tránh vẽ lại các công thức lặp lại.
  const formulaCache = new Map();

  async function renderMathRun(node) {
    const cacheKey = node.type + node.value;
    if (!formulaCache.has(cacheKey)) {
      formulaCache.set(cacheKey, formulaImage(node.value, node.type === "math"));
    }
    const image = await formulaCache.get(cacheKey);
    if (image) {
      return { text: "", math: image };
    }
    return {
      text: INVALID_FORMULA_FALLBACK_TEXT,
      italics: true,
    };
  }

  async function convertInlineNodes(nodes = [], style = {}) {
    const outputRuns = [];

    for (const node of nodes) {
      if (node.type === "inlineMath" || node.type === "math") {
        outputRuns.push({ ...style, ...(await renderMathRun(node)) });
      } else if (node.type === "strong") {
        outputRuns.push(...(await convertInlineNodes(node.children, { ...style, bold: true })));
      } else if (node.type === "emphasis") {
        outputRuns.push(...(await convertInlineNodes(node.children, { ...style, italics: true })));
      } else if (node.type === "link") {
        const safeHref = parseSafeHttpUrl(node.url);
        outputRuns.push(...(await convertInlineNodes(node.children, { ...style, url: safeHref })));
      } else if (node.type === "html") {
        continue;
      } else if (node.children) {
        outputRuns.push(...(await convertInlineNodes(node.children, style)));
      } else {
        const textValue = node.type === "break" ? "\n" : node.value || node.alt || "";
        outputRuns.push({ ...style, text: textValue });
      }
    }

    return outputRuns;
  }

  async function convertBlockNodes(nodes, options = {}) {
    const outputBlocks = [];

    for (const node of nodes) {
      if (node.type === "html" || node.type === "definition") {
        continue;
      }

      if (node.type === "list") {
        for (const [index, listItem] of node.children.entries()) {
          const itemBlocks = await convertBlockNodes(listItem.children, {
            ...options,
            indent: (options.indent || 0) + 1,
          });
          if (itemBlocks[0]) {
            itemBlocks[0].prefix = node.ordered ? `${(node.start || 1) + index}. ` : "• ";
          }
          outputBlocks.push(...itemBlocks);
        }
        continue;
      }

      if (node.type === "blockquote") {
        outputBlocks.push(...(await convertBlockNodes(node.children, { ...options, quote: true })));
        continue;
      }

      if (node.type === "table") {
        const parsedRows = [];
        for (const tableRow of node.children) {
          const parsedCells = await Promise.all(
            tableRow.children.map((cell) => convertInlineNodes(cell.children)),
          );
          parsedRows.push(parsedCells);
        }
        outputBlocks.push({
          ...options,
          table: { header: parsedRows[0], rows: parsedRows.slice(1) },
          runs: [],
        });
        continue;
      }

      let runs;
      if (node.type === "math") {
        runs = [await renderMathRun(node)];
      } else if (node.children) {
        runs = await convertInlineNodes(node.children);
      } else {
        runs = [{ text: node.value || "" }];
      }

      const block = { ...options, runs };
      if (node.type === "heading") {
        block.level = node.depth;
      }
      if (node.type === "code") {
        block.code = true;
      }
      outputBlocks.push(block);
    }

    return outputBlocks;
  }

  return convertBlockNodes(syntaxTree.children);
}

module.exports = { parseMathMarkdown, formulaImage };
