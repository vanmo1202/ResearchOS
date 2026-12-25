/**
 * Dịch vụ tạo và truy xuất báo cáo tổng hợp tiếng Việt cho luồng nghiên cứu legacy (Workflow 4).
 *
 * Nhiệm vụ:
 * - Xác thực cấu hình báo cáo (`title`, `language`, `style`, `outputLength`).
 * - Gọi Gemini (hoặc tạo báo cáo mẫu khi `MOCK_LLM !== "false"`) chỉ dựa trên bằng chứng và nguồn đã lọc.
 * - Lưu báo cáo vào bảng `reports` và chuyển trạng thái `requests` sang `completed` trong cùng 1 transaction.
 */

const { randomUUID } = require("node:crypto");
const database = require("../config/database");
const requestModel = require("../models/request.model");
const sourceModel = require("../models/source.model");
const evidenceService = require("./evidence.service");
const sourceRelevance = require("./source-relevance.service");
const llmService = require("./llm.service");
const logger = require("../utils/logger");

const ALLOWED_STYLES = ["academic", "professional", "summary"];
const ALLOWED_LENGTHS = ["short", "medium", "long"];
const READY_FOR_REPORT_STATUSES = ["analyzed_partial", "analyzed", "completed"];

const REPORT_SYSTEM_PROMPT =
  "You are a research report writing assistant. Use only the supplied evidence and sources. Return JSON with content (Vietnamese markdown report) and references (array copied from supplied sources). Do not invent facts or URLs.";

/**
 * Tạo đối tượng lỗi HTTP có gắn status code.
 */
function createHttpError(message, status) {
  return Object.assign(new Error(message), { status });
}

/**
 * Kiểm tra và chuẩn hóa cấu hình đầu vào cho báo cáo.
 */
function validateConfig(input = {}) {
  const config = {
    title: String(input.title || "Báo cáo nghiên cứu").trim(),
    language: input.language || "vi",
    style: input.style || "academic",
    outputLength: input.outputLength || "medium",
  };

  const isInvalid =
    !config.title ||
    config.language !== "vi" ||
    !ALLOWED_STYLES.includes(config.style) ||
    !ALLOWED_LENGTHS.includes(config.outputLength);

  if (isInvalid) {
    throw createHttpError("Invalid report configuration", 400);
  }
  return config;
}

/**
 * Tạo chuỗi ngữ cảnh văn bản (đề bài + bằng chứng + nguồn) có giới hạn ký tự gửi Gemini.
 */
function buildContext(request, evidence, sources, config) {
  const maxChars = Number(process.env.REPORT_MAX_CONTEXT_CHARS || 50000);
  const formattedRefs = sources
    .map((source, index) => `[Nguồn ${index + 1}] ${source.displayTitle || "Không có tiêu đề"} — ${source.url}`)
    .join("\n");
  const formattedEvidence = evidence
    .map((item) => `${item.citationLabel} ${item.researchQuestion}: ${item.evidenceText}`)
    .join("\n");

  return (
    `Chủ đề: ${request.topic}\n` +
    `Mục tiêu: ${request.goal}\n` +
    `Phạm vi: ${request.scope || "Không nêu"}\n` +
    `Độ dài: ${config.outputLength}\n\n` +
    `BẰNG CHỨNG:\n${formattedEvidence}\n\n` +
    `NGUỒN:\n${formattedRefs}`
  ).slice(0, maxChars);
}

/**
 * Tạo cấu trúc báo cáo Markdown mẫu từ bằng chứng và nguồn (dùng ở chế độ mock hoặc làm danh sách references gốc).
 */
function buildMockReport(request, evidence, sources, config) {
  const references = sources.map((source, index) => ({
    citationLabel: `[Nguồn ${index + 1}]`,
    title: source.displayTitle || "Nguồn tài liệu",
    url: source.url,
    provider: source.provider,
  }));

  const groupedSections = evidence
    .map((item) => `### ${item.researchQuestion}\n${item.evidenceText} ${item.citationLabel}`)
    .join("\n\n");

  const referenceLines = references
    .map((ref) => `${ref.citationLabel} ${ref.title || "Nguồn tài liệu"} — ${ref.url}`)
    .join("\n");

  const content =
    `# ${config.title}\n\n` +
    `## 1. Giới thiệu\n\n` +
    `Báo cáo này tổng hợp các bằng chứng thu thập được về **${request.topic}** trong phạm vi đã xác định.\n\n` +
    `## 2. Phân tích theo câu hỏi nghiên cứu\n\n` +
    `${groupedSections}\n\n` +
    `## 3. Hạn chế\n\n` +
    `Kết luận phụ thuộc vào các nguồn tài liệu đã thu thập và cần được kiểm chứng thêm.\n\n` +
    `## 4. Kết luận\n\n` +
    `Các bằng chứng trên cung cấp cơ sở ban đầu để trả lời mục tiêu nghiên cứu.\n\n` +
    `## 5. Tài liệu tham khảo\n\n` +
    `${referenceLines}`;

  return { content, references };
}

/**
 * Chuyển đổi một dòng bảng `reports` sang đối tượng camelCase chuẩn.
 */
function mapReportRow(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    requestId: row.request_id,
    title: row.title,
    language: row.language,
    style: row.style,
    outputLength: row.output_length,
    content: row.content,
    references: JSON.parse(row.references_json || "[]"),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Đọc báo cáo đã lưu của một yêu cầu nghiên cứu.
 */
async function getReport(requestId) {
  const row = await database.get("SELECT * FROM reports WHERE request_id = $1", [requestId]);
  return mapReportRow(row);
}

/**
 * Sinh và lưu báo cáo nghiên cứu cho `requestId` đã hoàn tất bước phân tích bằng chứng.
 */
async function generate(requestId, input) {
  const request = await requestModel.findById(requestId);
  if (!request) {
    throw createHttpError("Research request not found", 404);
  }
  if (!READY_FOR_REPORT_STATUSES.includes(request.status)) {
    throw createHttpError("Research must be analyzed first", 409);
  }

  const config = validateConfig(input);
  const evidence = await evidenceService.getEvidence(requestId);
  if (evidence.length === 0) {
    throw createHttpError("No relevant evidence found", 400);
  }

  const allSources = await sourceModel.getSourcesByRequestId(requestId);
  const sources = sourceRelevance.eligibleSources(request, allSources);

  // Gắn lại nhãn trích dẫn khớp chính xác thứ tự danh sách nguồn hợp lệ
  for (const item of evidence) {
    const sourceOrder = sources.findIndex((source) => source.id === item.sourceId) + 1;
    item.citationLabel = `[Nguồn ${sourceOrder}]`;
  }

  await requestModel.updateStatus(requestId, "generating_report");
  logger.info("Report", `Building context for request ${requestId}`);

  try {
    let reportOutput = buildMockReport(request, evidence, sources, config);
    const shouldCallLiveLlm = process.env.MOCK_LLM === "false" && process.env.MOCK_REPORT !== "true";

    if (shouldCallLiveLlm) {
      const generated = await llmService.generateJson(REPORT_SYSTEM_PROMPT, {
        request,
        config,
        context: buildContext(request, evidence, sources, config),
        references: reportOutput.references,
      });

      const isValidOutput =
        typeof generated.content === "string" &&
        generated.content.trim().length > 0 &&
        Array.isArray(generated.references);
      if (!isValidOutput) {
        throw new Error("Invalid report output");
      }

      // Chỉ giữ lại các tài liệu tham khảo có URL thực sự nằm trong danh sách nguồn hợp lệ
      reportOutput = {
        content: generated.content,
        references: generated.references.filter((ref) =>
          sources.some((source) => source.url === ref.url),
        ),
      };
    }

    const reportId = randomUUID();
    const timestamp = new Date().toISOString();

    await database.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO reports
           (id, request_id, title, language, style, output_length, content, references_json, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (request_id) DO UPDATE SET
           title = excluded.title,
           language = excluded.language,
           style = excluded.style,
           output_length = excluded.output_length,
           content = excluded.content,
           references_json = excluded.references_json,
           updated_at = excluded.updated_at`,
        [
          reportId,
          requestId,
          config.title,
          config.language,
          config.style,
          config.outputLength,
          reportOutput.content,
          JSON.stringify(reportOutput.references),
          timestamp,
        ],
      );
      await tx.run("UPDATE requests SET status = $1, updated_at = $2 WHERE id = $3", [
        "completed",
        timestamp,
        requestId,
      ]);
    });

    logger.info("Report", "Report saved");
    logger.info("Research", "Status: completed");

    const savedReport = await getReport(requestId);
    return {
      requestId,
      status: "completed",
      reportId: savedReport.id,
      title: savedReport.title,
      content: savedReport.content,
      references: savedReport.references,
    };
  } catch {
    await requestModel.updateStatus(requestId, "failed");
    throw createHttpError("Report generation failed", 502);
  }
}

module.exports = { generate, getReport, buildContext, validateConfig };
