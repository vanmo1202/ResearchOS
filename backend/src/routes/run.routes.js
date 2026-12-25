/**
 * Định tuyến API cho hệ thống lượt chạy nghiên cứu 6 giai đoạn (Research Runs / WF01)
 * và các endpoint nội bộ (`/internal/...`) phục vụ n8n WF01 & WF05.
 *
 * Bảo vệ tài nguyên:
 * - Áp dụng rate limit theo IP (tối đa 20 yêu cầu/phút) cho thao tác tạo lượt chạy và thử lại.
 * - Các route nội bộ yêu cầu khóa `X-Internal-Api-Key` (`internalAuth`) và kiểm tra quyền sở hữu.
 */

const router = require("express").Router();
const runController = require("../controllers/run.controller");
const runExportService = require("../services/run-export.service");
const { internalAuth, internalResearchOwner, internalRunAccess } = require("../auth/internal");
const scheduleRoutes = require("../schedules/routes");

const RATE_LIMIT_WINDOW_MS = 60000;
const RATE_LIMIT_MAX_REQUESTS = 20;
const MAX_TRACKED_IPS = 10000;
const EXPORT_FORMATS = ["docx", "pdf"];

const rateLimitWindows = new Map();

/**
 * Giới hạn tần suất gửi yêu cầu tạo lượt chạy hoặc retry theo địa chỉ IP client.
 * Trả về HTTP 429 kèm header `Retry-After: 60` nếu vượt quá 20 lần/phút.
 */
function rateLimitRunRequests(req, res, next) {
  const clientIp = req.ip;
  const currentTime = Date.now();
  const existingWindow = rateLimitWindows.get(clientIp);

  // Dọn các cửa sổ đã hết hạn để tránh phình bộ nhớ khi có nhiều IP
  if (rateLimitWindows.size > MAX_TRACKED_IPS) {
    for (const [ipKey, windowEntry] of rateLimitWindows) {
      if (windowEntry.until < currentTime) {
        rateLimitWindows.delete(ipKey);
      }
    }
  }

  if (!existingWindow || existingWindow.until < currentTime) {
    rateLimitWindows.set(clientIp, { until: currentTime + RATE_LIMIT_WINDOW_MS, count: 1 });
    return next();
  }

  existingWindow.count += 1;
  if (existingWindow.count > RATE_LIMIT_MAX_REQUESTS) {
    return res
      .status(429)
      .set("Retry-After", "60")
      .json({ success: false, error: "Too many run requests" });
  }

  next();
}

// --- API công khai cho người dùng (/api/research/...) ---

router.get("/", runController.list);
router.post("/:requestId/runs", rateLimitRunRequests, runController.create);
router.get("/:requestId/runs/:runId/progress", runController.progress);
router.post("/runs/:runId/retry", rateLimitRunRequests, runController.retry);
router.post("/runs/:runId/cancel", runController.cancel);
router.get("/runs/:runId/sources", runController.sources);
router.get("/runs/:runId/evidence", runController.evidence);
router.get("/runs/:runId/reports", runController.reports);

// Xuất một phiên bản báo cáo (report_versions) sang Word (.docx) hoặc PDF (.pdf)
for (const format of EXPORT_FORMATS) {
  router.get(`/reports/:reportId/export/${format}`, async (req, res) => {
    const exportedFile = await runExportService.exportReport(req.params.reportId, format);
    res
      .set("Content-Type", exportedFile.mime)
      .set("Content-Disposition", `attachment; filename="${exportedFile.filename}"`)
      .send(exportedFile.buffer);
  });
}

// --- API nội bộ cho n8n WF01 & WF05 (/internal/...) ---

const internal = require("express").Router();
internal.use(internalAuth);
internal.use("/research/schedules", scheduleRoutes.internalRouter);
internal.post("/runs/:runId/jobs", internalResearchOwner, internalRunAccess, runController.dispatch);
internal.get("/jobs/:jobId", internalResearchOwner, internalRunAccess, runController.job);

module.exports = { router, internal };
