const path = require("node:path");
const PDFDocument = require("pdfkit");

const PAGE_MARGIN_TOP = 56;
const PAGE_MARGIN_BOTTOM = 56;
const PAGE_MARGIN_LEFT = 64;
const PAGE_MARGIN_RIGHT = 56;
const HORIZONTAL_MARGINS_TOTAL = PAGE_MARGIN_LEFT + PAGE_MARGIN_RIGHT;

const DEFAULT_BODY_FONT_SIZE = 12;
const TABLE_FONT_SIZE = 11;
const TABLE_CELL_PADDING = 7;
const LINE_HEIGHT_MULTIPLIER = 1.6;
const LINK_COLOR_HEX = "#174b85";
const TEXT_COLOR_HEX = "#17202a";
const TABLE_HEADER_BG_HEX = "#eef3ef";
const TABLE_BODY_BG_HEX = "#ffffff";
const TABLE_BORDER_HEX = "#b9c8bd";

const FONT_DIRECTORY = path.join(__dirname, "../../assets/fonts");
const FONT_VARIANTS = [
  ["regular", "Regular"],
  ["bold", "Bold"],
  ["italic", "Italic"],
  ["bolditalic", "BoldItalic"],
];

/**
 * Chỉ chấp nhận đường dẫn http/https không chứa thông tin đăng nhập để gắn liên kết trong PDF.
 */
function safeUrl(value) {
  try {
    const parsedUrl = new URL(value);
    const isHttp = parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:";
    if (isHttp && !parsedUrl.username && !parsedUrl.password) {
      return parsedUrl.href;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Chọn tên phông chữ tương ứng với tổ hợp đậm (bold) và nghiêng (italics).
 */
function selectFontName(run) {
  if (run.bold && run.italics) {
    return "bolditalic";
  }
  if (run.bold) {
    return "bold";
  }
  if (run.italics) {
    return "italic";
  }
  return "regular";
}

/**
 * Kết xuất dữ liệu báo cáo (tiêu đề, thân văn bản, công thức ảnh PNG, bảng và tài liệu tham khảo)
 * thành tập tin PDF khổ A4 sử dụng bộ phông Liberation Serif hỗ trợ đầy đủ tiếng Việt.
 *
 * @param {object} data Gói dữ liệu xuất báo cáo từ report-export hoặc run-export.
 * @returns {Promise<Buffer>} Bộ đệm nhị phân của file PDF.
 */
function renderPdf(data) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margins: {
        top: PAGE_MARGIN_TOP,
        bottom: PAGE_MARGIN_BOTTOM,
        left: PAGE_MARGIN_LEFT,
        right: PAGE_MARGIN_RIGHT,
      },
      info: { Title: data.report.title, Author: "ResearchOS" },
    });

    const outputChunks = [];
    doc.on("data", (chunk) => outputChunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(outputChunks)));
    doc.on("error", reject);

    const getBottomLimitY = () => doc.page.height - PAGE_MARGIN_BOTTOM;
    const printableWidth = doc.page.width - HORIZONTAL_MARGINS_TOTAL;

    for (const [fontAlias, fileSuffix] of FONT_VARIANTS) {
      doc.registerFont(fontAlias, path.join(FONT_DIRECTORY, `LiberationSerif-${fileSuffix}.ttf`));
    }

    function applyFont(run, fontSize) {
      doc.font(selectFontName(run)).fontSize(fontSize);
    }

    /**
     * Dàn trang một mảng runs (chữ và công thức ảnh) thành từng dòng vừa khít chiều rộng cho phép.
     */
    function layoutRunsIntoLines(runs, maxWidth, fontSize, maxMathHeight = 500) {
      const lines = [];
      let currentLineItems = [];
      let usedWidth = 0;
      let lineHeight = fontSize * LINE_HEIGHT_MULTIPLIER;

      function flushCurrentLine() {
        if (currentLineItems.length > 0) {
          lines.push({ items: currentLineItems, height: lineHeight });
        }
        currentLineItems = [];
        usedWidth = 0;
        lineHeight = fontSize * LINE_HEIGHT_MULTIPLIER;
      }

      for (const run of runs) {
        if (run.math) {
          const scaleRatio = Math.min(
            1,
            maxWidth / run.math.width,
            maxMathHeight / run.math.height,
          );
          const scaledItem = {
            ...run,
            width: run.math.width * scaleRatio,
            height: run.math.height * scaleRatio,
          };

          if (run.math.display) {
            flushCurrentLine();
          }
          if (usedWidth + scaledItem.width > maxWidth) {
            flushCurrentLine();
          }

          const xPosition = run.math.display ? (maxWidth - scaledItem.width) / 2 : usedWidth;
          currentLineItems.push({ ...scaledItem, x: xPosition });
          usedWidth += scaledItem.width;
          lineHeight = Math.max(lineHeight, scaledItem.height + 8);

          if (run.math.display) {
            flushCurrentLine();
          }
          continue;
        }

        applyFont(run, fontSize);
        const wordParts = String(run.text || "")
          .split(/(\n|[^\S\n]+|[^\s]+)/)
          .filter(Boolean);

        for (const part of wordParts) {
          if (part === "\n") {
            flushCurrentLine();
            continue;
          }

          const partWidth = doc.widthOfString(part);
          if (usedWidth + partWidth > maxWidth) {
            flushCurrentLine();
          }
          if (usedWidth === 0 && /^\s+$/.test(part)) {
            continue;
          }

          // Cắt nhỏ các chuỗi quá dài (như URL không có dấu cách) để không tràn lề phải trang giấy.
          let currentPiece = "";
          for (const character of part) {
            if (doc.widthOfString(currentPiece + character) > maxWidth) {
              currentLineItems.push({ ...run, text: currentPiece, x: 0 });
              flushCurrentLine();
              currentPiece = "";
            }
            currentPiece += character;
          }

          const pieceWidth = doc.widthOfString(currentPiece);
          currentLineItems.push({ ...run, text: currentPiece, x: usedWidth });
          usedWidth += pieceWidth;
        }
      }

      flushCurrentLine();
      return lines;
    }

    /**
     * Vẽ một dòng đã dàn trang (gồm chữ có link và/hoặc ảnh công thức toán) tại tọa độ (startX, startY).
     */
    function drawLine(line, startX, startY, fontSize) {
      for (const item of line.items) {
        if (item.math) {
          const imageY = startY + (line.height - item.height) / 2;
          doc.image(item.math.buffer, startX + item.x, imageY, {
            width: item.width,
            height: item.height,
          });
          continue;
        }

        applyFont(item, fontSize);
        const linkUrl = safeUrl(item.url);
        const textOptions = { lineBreak: false };
        if (linkUrl) {
          textOptions.link = linkUrl;
          textOptions.underline = true;
        }

        doc
          .fillColor(linkUrl ? LINK_COLOR_HEX : TEXT_COLOR_HEX)
          .text(
            item.text,
            startX + item.x,
            startY + (line.height - fontSize * 1.2) / 2,
            textOptions,
          );
      }
    }

    let cursorY = PAGE_MARGIN_TOP;

    function startNewPage() {
      doc.addPage();
      cursorY = PAGE_MARGIN_TOP;
    }

    function drawParagraph(
      runs,
      { size = DEFAULT_BODY_FONT_SIZE, indent = 0, heading = false } = {},
    ) {
      if (heading && cursorY + 70 > getBottomLimitY()) {
        startNewPage();
      }

      const lines = layoutRunsIntoLines(runs, printableWidth - indent, size);
      for (const line of lines) {
        if (cursorY + line.height > getBottomLimitY()) {
          startNewPage();
        }
        drawLine(line, PAGE_MARGIN_LEFT + indent, cursorY, size);
        cursorY += line.height;
      }
      cursorY += size * 0.6;
    }

    /**
     * Vẽ bảng dữ liệu có tự động ngắt trang theo từng dòng con và lặp lại hàng tiêu đề nếu đủ chỗ.
     */
    function drawTable(block) {
      const columnCount = Math.max(1, block.table.header.length);
      const columnWidth = printableWidth / columnCount;
      const cellContentWidth = columnWidth - TABLE_CELL_PADDING * 2;
      const allRows = [block.table.header, ...block.table.rows];

      const headerCells = block.table.header.map((cellRuns) =>
        layoutRunsIntoLines(
          cellRuns.map((run) => ({ ...run, bold: true })),
          cellContentWidth,
          TABLE_FONT_SIZE,
        ),
      );
      const headerLineCount = Math.max(1, ...headerCells.map((cell) => cell.length));

      let headerHeight = 0;
      for (let lineIndex = 0; lineIndex < headerLineCount; lineIndex += 1) {
        const maxLineHeight = Math.max(
          TABLE_FONT_SIZE * LINE_HEIGHT_MULTIPLIER,
          ...headerCells.map((cell) => cell[lineIndex]?.height || 0),
        );
        headerHeight += maxLineHeight + TABLE_CELL_PADDING * 2;
      }

      const printableHeight = getBottomLimitY() - PAGE_MARGIN_TOP;
      // Chỉ lặp lại hàng tiêu đề ở trang mới khi chiều cao tiêu đề không vượt quá 1/3 trang.
      const shouldRepeatHeader = headerHeight <= printableHeight / 3;
      const maxMathHeight =
        printableHeight - (shouldRepeatHeader ? headerHeight : 0) - TABLE_CELL_PADDING * 2 - 8;

      function drawTableRow(row, isHeaderRow) {
        const cellLines = isHeaderRow
          ? headerCells
          : row.map((cellRuns) =>
              layoutRunsIntoLines(cellRuns, cellContentWidth, TABLE_FONT_SIZE, maxMathHeight),
            );
        const rowLineCount = Math.max(1, ...cellLines.map((cell) => cell.length));

        // Vẽ từng dải dòng con để ngay cả ô rất cao cũng sang trang an toàn không bị tràn.
        for (let lineIndex = 0; lineIndex < rowLineCount; lineIndex += 1) {
          const stripHeight =
            Math.max(
              TABLE_FONT_SIZE * LINE_HEIGHT_MULTIPLIER,
              ...cellLines.map((cell) => cell[lineIndex]?.height || 0),
            ) +
            TABLE_CELL_PADDING * 2;

          if (cursorY + stripHeight > getBottomLimitY()) {
            startNewPage();
            if (!isHeaderRow && shouldRepeatHeader) {
              drawTableRow(block.table.header, true);
            }
          }

          for (let columnIndex = 0; columnIndex < columnCount; columnIndex += 1) {
            const cellX = PAGE_MARGIN_LEFT + columnIndex * columnWidth;
            const fillColor = isHeaderRow ? TABLE_HEADER_BG_HEX : TABLE_BODY_BG_HEX;
            doc
              .save()
              .rect(cellX, cursorY, columnWidth, stripHeight)
              .fillAndStroke(fillColor, TABLE_BORDER_HEX)
              .restore();

            const lineToDraw = cellLines[columnIndex]?.[lineIndex];
            if (lineToDraw) {
              drawLine(
                lineToDraw,
                cellX + TABLE_CELL_PADDING,
                cursorY + TABLE_CELL_PADDING,
                TABLE_FONT_SIZE,
              );
            }
          }
          cursorY += stripHeight;
        }
      }

      for (const [rowIndex, row] of allRows.entries()) {
        drawTableRow(row, rowIndex === 0);
      }
      cursorY += 10;
    }

    try {
      drawParagraph([{ text: data.report.title, bold: true }], {
        size: 20,
        heading: true,
      });
      drawParagraph([{ text: `Chủ đề: ${data.request.topic}` }]);
      drawParagraph([{ text: `Ngày tạo: ${data.created}` }]);

      for (const block of data.body) {
        if (block.tableContinuation) {
          continue;
        }
        if (block.table) {
          drawTable(block);
          continue;
        }

        const blockRuns = [
          ...(block.prefix ? [{ text: block.prefix }] : []),
          ...block.runs.map((run) => ({
            ...run,
            bold: Boolean(block.level || run.bold),
          })),
        ];

        const fontSize = block.level
          ? Math.max(13, 19 - block.level)
          : DEFAULT_BODY_FONT_SIZE;
        const indentPoints = block.indent || block.quote ? 18 * (block.indent || 1) : 0;

        drawParagraph(blockRuns, {
          size: fontSize,
          heading: Boolean(block.level),
          indent: indentPoints,
        });
      }

      drawParagraph([{ text: "Tài liệu tham khảo", bold: true }], {
        size: 17,
        heading: true,
      });
      for (const reference of data.references) {
        drawParagraph([
          { text: `${reference.citationLabel} ${reference.title} — ` },
          { text: reference.url, url: safeUrl(reference.url) },
        ]);
      }

      doc.end();
    } catch (error) {
      doc.destroy(error);
    }
  });
}

module.exports = { renderPdf };
