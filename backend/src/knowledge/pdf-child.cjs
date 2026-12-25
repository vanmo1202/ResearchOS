// Tiến trình con riêng biệt có giới hạn RAM và thời gian:
// việc phân tích PDF không bao giờ làm nghẽn luồng HTTP hoặc vòng lặp worker nghiên cứu.
const fs = require("node:fs/promises");

const MAX_CHARS_PER_PAGE = 200000;
const MAX_TOTAL_CHARS = 2000000;
const MIN_EXTRACTABLE_CHARS = 20;

/**
 * Tạo lỗi kèm mã lỗi chuẩn để gửi về tiến trình cha qua kênh IPC.
 */
function createParserError(code) {
  return Object.assign(new Error(code), { code });
}

/**
 * Đọc file PDF theo tham số dòng lệnh [filePath, maxPages] bằng pdfjs-dist,
 * kiểm tra mã hóa, giới hạn số trang/ký tự và gửi mảng các trang văn bản về tiến trình cha.
 */
async function runPdfExtractor() {
  const filePath = process.argv[2];
  const maxAllowedPages = Number(process.argv[3]);
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");

  const loadingTask = getDocument({
    data: new Uint8Array(await fs.readFile(filePath)),
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    stopAtErrors: true,
    useWorkerFetch: false,
    verbosity: 0,
    maxImageSize: 1,
    isOffscreenCanvasSupported: false,
  });

  try {
    const pdfDocument = await loadingTask.promise;

    if ((await pdfDocument.getPermissions()) !== null) {
      throw createParserError("ENCRYPTED_PDF");
    }
    if (pdfDocument.numPages > maxAllowedPages) {
      throw createParserError("PAGE_LIMIT");
    }

    const extractedPages = [];
    let totalExtractedChars = 0;

    for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
      const page = await pdfDocument.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const pageText = textContent.items
        .map((item) => item.str || "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

      totalExtractedChars += pageText.length;
      if (pageText.length > MAX_CHARS_PER_PAGE || totalExtractedChars > MAX_TOTAL_CHARS) {
        throw createParserError("TEXT_LIMIT");
      }

      extractedPages.push({ page: pageNumber, content: pageText });
      page.cleanup();
    }

    // Nếu PDF chỉ là ảnh scan (quá ít chữ trích được), trả mã OCR_REQUIRED.
    if (totalExtractedChars < MIN_EXTRACTABLE_CHARS) {
      throw createParserError("OCR_REQUIRED");
    }

    process.send({ pages: extractedPages });
  } finally {
    await loadingTask.destroy();
  }
}

runPdfExtractor()
  .catch((error) => {
    const errorCode =
      error.name === "PasswordException" ? "ENCRYPTED_PDF" : error.code || "INVALID_PDF";
    process.send({ error: errorCode });
  })
  .finally(() => {
    process.disconnect();
  });
