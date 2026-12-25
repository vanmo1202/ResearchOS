// Bố cục báo cáo Word học thuật chuẩn tiếng Việt. Chỉ trình bày dữ liệu, tuyệt đối không viết lại bằng chứng.
const {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  Footer,
  Header,
  HeadingLevel,
  ImageRun,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  Table,
  TableCell,
  TableOfContents,
  TableRow,
  TextRun,
  WidthType,
} = require("docx");

const PRIMARY_FONT = "Times New Roman";
const CODE_FONT = "Courier New";
const BODY_FONT_SIZE = 26; // 13 pt (DOCX tính bằng half-points).
const CODE_FONT_SIZE = 22;
const HEADING_SIZES = [32, 29, 27, 26, 26, 26];
const HEADING_LEVELS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
];

const A4_PAGE = {
  width: 11906,
  height: 16838,
  margin: { top: 1417, bottom: 1417, left: 1701, right: 1134, header: 708, footer: 708 },
};
const CONTENT_WIDTH_DXA = A4_PAGE.width - A4_PAGE.margin.left - A4_PAGE.margin.right;
const TABLE_BORDER = { style: BorderStyle.SINGLE, color: "7A7A7A", size: 4 };

/**
 * Kiểm tra đường dẫn có phải http/https hợp lệ hay không.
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
 * Định dạng ngày hiển thị theo chuẩn tiếng Việt (Asia/Ho_Chi_Minh).
 */
function formatReadableDate(value) {
  const date = new Date(value);
  if (Number.isFinite(date.valueOf())) {
    return new Intl.DateTimeFormat("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" }).format(date);
  }
  return String(value || "");
}

/**
 * Ghép phần chữ thuần từ mảng runs (dùng để tạo mục lục và kiểm tra tiêu đề trùng).
 */
function extractPlainText(runs = []) {
  return runs.map((run) => String(run.text || "")).join("");
}

/**
 * Chuyển đổi mảng runs thành các phần tử TextRun, ExternalHyperlink hoặc ImageRun (công thức LaTeX).
 */
function buildStyledRuns(runs = [], options = {}) {
  return runs.map((run) => {
    if (run.math) {
      const maxWidthPoints = options.maxWidth || CONTENT_WIDTH_DXA / 20;
      const scale = Math.min(1, maxWidthPoints / run.math.width);
      return new ImageRun({
        type: "png",
        data: run.math.buffer,
        transformation: {
          width: (run.math.width * scale * 96) / 72,
          height: (run.math.height * scale * 96) / 72,
        },
        altText: {
          title: "Công thức toán học",
          description: run.math.source,
          name: "LaTeX",
        },
      });
    }

    const linkUrl = safeUrl(run.url);
    const textRunOptions = {
      text: String(run.text ?? ""),
      font: options.font || PRIMARY_FONT,
      size: options.size || BODY_FONT_SIZE,
      bold: Boolean(options.bold || run.bold),
      italics: Boolean(options.italics || run.italics),
    };
    if (linkUrl) {
      textRunOptions.color = "174B85";
      textRunOptions.underline = {};
    }

    const textRun = new TextRun(textRunOptions);
    if (linkUrl) {
      return new ExternalHyperlink({ link: linkUrl, children: [textRun] });
    }
    return textRun;
  });
}

/**
 * Xác định kiểu căn lề cho một đoạn văn bản nội dung.
 */
function resolveBodyAlignment(block, isDisplayMath) {
  if (isDisplayMath) {
    return AlignmentType.CENTER;
  }
  if (block.code || block.quote) {
    return AlignmentType.LEFT;
  }
  return AlignmentType.JUSTIFIED;
}

/**
 * Xác định độ thụt lề cho đoạn văn (công thức khối, danh sách, trích dẫn, mã nguồn hoặc đoạn thường).
 */
function resolveBodyIndent(block, isDisplayMath, isListItem, indentDepth) {
  if (isDisplayMath) {
    return {};
  }
  if (isListItem) {
    return { left: indentDepth * 480, hanging: 260 };
  }
  if (block.quote) {
    return { left: 700, right: 300 };
  }
  if (block.code) {
    return { left: 400 };
  }
  return { firstLine: 567 };
}

/**
 * Dựng một đoạn văn bản thân bài (Paragraph) từ cấu trúc block.
 */
function createBodyParagraph(block) {
  const isListItem = Boolean(block.prefix);
  const isDisplayMath = block.runs?.length === 1 && block.runs[0].math?.display;
  const indentDepth = Math.min(5, Math.max(1, Number(block.indent) || 1));

  const combinedRuns = [
    ...(isListItem ? [{ text: block.prefix }] : []),
    ...(block.runs || []),
  ];

  return new Paragraph({
    children: buildStyledRuns(combinedRuns, {
      size: block.code ? CODE_FONT_SIZE : BODY_FONT_SIZE,
      font: block.code ? CODE_FONT : PRIMARY_FONT,
      italics: block.quote,
    }),
    alignment: resolveBodyAlignment(block, isDisplayMath),
    spacing: { before: 0, after: 140, line: 360 },
    indent: resolveBodyIndent(block, isDisplayMath, isListItem, indentDepth),
    keepTogether: Boolean(block.code),
  });
}

/**
 * Dựng đoạn tiêu đề (Heading 1..6) kèm keepNext để tiêu đề không bị tách khỏi đoạn nội dung bên dưới.
 */
function createHeadingParagraph(block) {
  const headingDepth = Math.min(6, Math.max(1, Number(block.level) || 1));
  return new Paragraph({
    children: buildStyledRuns(block.runs || [], {
      size: HEADING_SIZES[headingDepth - 1],
      bold: true,
    }),
    heading: HEADING_LEVELS[headingDepth - 1],
    keepNext: true,
    keepTogether: true,
    alignment: AlignmentType.LEFT,
    spacing: { before: headingDepth === 1 ? 300 : 220, after: 140, line: 320 },
  });
}

/**
 * Dựng bảng Word chuẩn có kẻ viền và lặp lại hàng tiêu đề khi sang trang.
 */
function createWordTable(block) {
  const allRows = [block.table.header, ...block.table.rows];
  const columnCount = Math.max(1, block.table.header.length);
  const cellMaxWidthPoints = CONTENT_WIDTH_DXA / columnCount / 20 - 18;

  return new Table({
    width: { size: CONTENT_WIDTH_DXA, type: WidthType.DXA },
    borders: {
      top: TABLE_BORDER,
      bottom: TABLE_BORDER,
      left: TABLE_BORDER,
      right: TABLE_BORDER,
      insideHorizontal: TABLE_BORDER,
      insideVertical: TABLE_BORDER,
    },
    rows: allRows.map((row, rowIndex) => {
      const isHeaderRow = rowIndex === 0;
      return new TableRow({
        cantSplit: true,
        ...(isHeaderRow ? { tableHeader: true } : {}),
        children: Array.from({ length: columnCount }, (_, columnIndex) => {
          const cellRuns = row[columnIndex] || [{ text: "" }];
          return new TableCell({
            children: [
              new Paragraph({
                children: buildStyledRuns(cellRuns, {
                  size: 24,
                  bold: isHeaderRow,
                  maxWidth: cellMaxWidthPoints,
                }),
                spacing: { before: 0, after: 0, line: 300 },
                alignment: AlignmentType.LEFT,
              }),
            ],
          });
        }),
      });
    }),
  });
}

/**
 * Tạo trang bìa cho báo cáo Word gồm tiêu đề, chủ đề nghiên cứu và ngày tạo.
 */
function createCoverPage(data) {
  const title = String(data.report?.title || data.request?.topic || "Báo cáo nghiên cứu");
  const subject = String(data.request?.topic || title);

  return [
    new Paragraph({
      children: buildStyledRuns([{ text: "BÁO CÁO NGHIÊN CỨU" }], { size: 34, bold: true }),
      alignment: AlignmentType.CENTER,
      spacing: { before: 2500, after: 520 },
    }),
    new Paragraph({
      children: buildStyledRuns([{ text: title }], { size: 40, bold: true }),
      alignment: AlignmentType.CENTER,
      spacing: { after: 700, line: 400 },
    }),
    new Paragraph({
      children: buildStyledRuns([{ text: `Chủ đề: ${subject}` }], { size: 26 }),
      alignment: AlignmentType.CENTER,
      spacing: { after: 280, line: 360 },
    }),
    new Paragraph({
      children: buildStyledRuns([{ text: `Ngày tạo: ${formatReadableDate(data.created)}` }], {
        size: 24,
      }),
      alignment: AlignmentType.CENTER,
      spacing: { after: 360 },
    }),
    new Paragraph({ children: [new PageBreak()] }),
  ];
}

/**
 * Tạo mục "Tài liệu tham khảo" ở cuối tài liệu Word.
 */
function createReferencesSection(data) {
  const sectionParagraphs = [
    createHeadingParagraph({ level: 1, runs: [{ text: "Tài liệu tham khảo" }] }),
  ];
  const referenceList = Array.isArray(data.references) ? data.references : [];

  if (referenceList.length === 0) {
    sectionParagraphs.push(
      createBodyParagraph({
        runs: [{ text: "Chưa có tài liệu tham khảo được lưu trong báo cáo." }],
      }),
    );
    return sectionParagraphs;
  }

  for (const reference of referenceList) {
    const label = String(reference.citationLabel || "");
    const title = String(reference.title || "Nguồn tài liệu");
    const linkUrl = safeUrl(reference.url);
    const labelPrefix = label ? `${label} ` : "";

    const runs = [{ text: `${labelPrefix}${title}` }];
    if (linkUrl) {
      runs.push({ text: " — " }, { text: linkUrl, url: linkUrl });
    }

    sectionParagraphs.push(
      new Paragraph({
        children: buildStyledRuns(runs, { size: 24 }),
        alignment: AlignmentType.LEFT,
        spacing: { after: 160, line: 330 },
        indent: { left: 400, hanging: 400 },
      }),
    );
  }

  return sectionParagraphs;
}

/**
 * Kết xuất toàn bộ báo cáo thành bộ đệm file Word (.docx) gồm trang bìa, mục lục tự động,
 * nội dung chính (văn bản, bảng, công thức PNG) và mục tài liệu tham khảo.
 *
 * @param {object} data Gói dữ liệu báo cáo đã xử lý Markdown & công thức toán.
 * @returns {Promise<Buffer>} Bộ đệm nhị phân của file DOCX.
 */
async function renderDocx(data) {
  const title = String(data.report?.title || data.request?.topic || "Báo cáo nghiên cứu");
  const allBlocks = data.body || [];

  const firstHeading = allBlocks.find((block) => block.level);
  const shouldDropDuplicateTitleHeading = Boolean(
    firstHeading?.level === 1 && extractPlainText(firstHeading.runs).trim() === title.trim(),
  );
  const contentBlocks = shouldDropDuplicateTitleHeading
    ? allBlocks.filter((block) => block !== firstHeading)
    : allBlocks;

  const tocEntries = contentBlocks
    .filter((block) => block.level >= 1 && block.level <= 3)
    .map((block) => ({ title: extractPlainText(block.runs).trim(), level: block.level }))
    .filter((entry) => entry.title);
  tocEntries.push({ title: "Tài liệu tham khảo", level: 1 });

  const documentChildren = [
    ...createCoverPage(data),
    new Paragraph({
      children: buildStyledRuns([{ text: "MỤC LỤC" }], { size: 32, bold: true }),
      alignment: AlignmentType.CENTER,
      spacing: { after: 360 },
    }),
    new TableOfContents("Mục lục", {
      hyperlink: true,
      headingStyleRange: "1-3",
      cachedEntries: tocEntries,
    }),
    new Paragraph({ children: [new PageBreak()] }),
  ];

  for (const block of contentBlocks) {
    if (block.tableContinuation) {
      continue;
    }
    if (block.table) {
      documentChildren.push(createWordTable(block));
    } else if (block.level) {
      documentChildren.push(createHeadingParagraph(block));
    } else {
      documentChildren.push(createBodyParagraph(block));
    }
  }

  documentChildren.push(...createReferencesSection(data));

  const wordDocument = new Document({
    creator: "ResearchOS",
    title,
    subject: String(data.request?.topic || title),
    features: { updateFields: true },
    styles: {
      default: {
        document: {
          run: { font: PRIMARY_FONT, size: BODY_FONT_SIZE },
        },
      },
    },
    sections: [
      {
        properties: {
          titlePage: true,
          page: {
            size: { width: A4_PAGE.width, height: A4_PAGE.height },
            margin: A4_PAGE.margin,
          },
        },
        headers: {
          default: new Header({
            children: [
              new Paragraph({
                children: buildStyledRuns([{ text: "RESEARCHOS  |  BÁO CÁO NGHIÊN CỨU" }], {
                  size: 18,
                }),
                alignment: AlignmentType.RIGHT,
              }),
            ],
          }),
        },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                children: [
                  new TextRun({
                    children: ["Trang ", PageNumber.CURRENT],
                    font: PRIMARY_FONT,
                    size: 20,
                  }),
                ],
                alignment: AlignmentType.CENTER,
              }),
            ],
          }),
        },
        children: documentChildren,
      },
    ],
  });

  return Packer.toBuffer(wordDocument);
}

module.exports = { renderDocx };
