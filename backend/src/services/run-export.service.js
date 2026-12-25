const db = require("../config/database");
const reportExporter = require("./report-export.service");
const { parseMathMarkdown } = require("./report-math.service");

const REFERENCES_HEADING_SPLIT_PATTERN = /^## (?:Tài liệu tham khảo|References)[ \t]*\r?$/m;
const DOCX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PDF_MIME_TYPE = "application/pdf";

/**
 * Xuất một phiên bản báo cáo cụ thể trong bảng report_versions (luồng Research Run v2)
 * ra tệp Word (.docx) hoặc PDF (.pdf).
 *
 * @param {string} reportVersionId UUID của phiên bản báo cáo trong report_versions.
 * @param {"docx"|"pdf"} format Định dạng đầu ra.
 * @returns {Promise<{buffer: Buffer, filename: string, mime: string}>}
 */
async function exportReport(reportVersionId, format) {
  const reportVersion = await db.get("SELECT * FROM report_versions WHERE id = $1", [
    reportVersionId,
  ]);
  if (!reportVersion) {
    throw Object.assign(new Error("Report not found"), { status: 404 });
  }

  const run = await db.get("SELECT * FROM research_runs WHERE id = $1", [reportVersion.run_id]);
  const inputSnapshot = JSON.parse(run.input_snapshot_json);
  const references = JSON.parse(reportVersion.references_json);
  const bodyMarkdown = reportVersion.content.split(REFERENCES_HEADING_SPLIT_PATTERN)[0];

  const exportPayload = {
    report: { ...reportVersion, title: inputSnapshot.topic },
    request: inputSnapshot,
    references,
    created: reportVersion.created_at,
    body: await parseMathMarkdown(bodyMarkdown),
  };

  const isDocx = format === "docx";
  const fileBuffer = isDocx
    ? await reportExporter.renderDocx(exportPayload)
    : await reportExporter.renderPdf(exportPayload);

  return {
    buffer: fileBuffer,
    filename: `research-${reportVersionId}.${format}`,
    mime: isDocx ? DOCX_MIME_TYPE : PDF_MIME_TYPE,
  };
}

module.exports = { exportReport };
