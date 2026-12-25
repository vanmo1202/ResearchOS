/**
 * Định tuyến API nghiên cứu (tạo yêu cầu nghiên cứu, truy xuất kế hoạch/nguồn/bằng chứng/báo cáo
 * và xuất file Word/PDF theo requestId).
 *
 * Ghi chú:
 * - Khi `executionMode === "async"`, route tạo nhanh bản ghi `requests` ở trạng thái `created`
 *   để frontend tiếp tục gọi `POST /api/research/:requestId/runs` khởi chạy pipeline 6 giai đoạn.
 * - Khi không có `executionMode === "async"`, route chuyển sang luồng đồng bộ `controller.create`.
 */

const { randomUUID } = require("node:crypto");
const router = require("express").Router();
const researchController = require("../controllers/research.controller");
const validateResearch = require("../middlewares/validateResearch");
const requestModel = require("../models/request.model");
const reportExportService = require("../services/report-export.service");

const EXPORT_FORMATS = ["docx", "pdf"];

// Tạo yêu cầu nghiên cứu mới (hỗ trợ cả chế độ async cho luồng 6 giai đoạn và chế độ đồng bộ)
router.post("/", validateResearch, async (req, res, next) => {
  if (req.body.executionMode !== "async") {
    return researchController.create(req, res, next);
  }

  const requestId = randomUUID();
  await requestModel.create({
    id: requestId,
    ...req.researchInput,
    ownerId: req.owner,
    status: "created",
    createdAt: new Date().toISOString(),
  });
  res.status(201).json({ success: true, data: { requestId, status: "created" } });
});

router.get("/:id", researchController.getById);
router.post("/:id/search", researchController.search);
router.get("/:id/sources", researchController.getSources);
router.post("/:id/analyze", researchController.analyze);
router.get("/:id/evidence", researchController.getEvidence);
router.post("/:id/report", researchController.report);
router.get("/:id/report", researchController.getReport);

// Xuất báo cáo nghiên cứu (legacy request) sang file Word (.docx) hoặc PDF (.pdf)
for (const format of EXPORT_FORMATS) {
  router.get(`/:id/report/export/${format}`, async (req, res, next) => {
    try {
      const exportedFile = await reportExportService.exportReport(req.params.id, format);
      res.set("Content-Type", exportedFile.mime);
      res.set("Content-Disposition", `attachment; filename="${exportedFile.filename}"`);
      res.send(exportedFile.buffer);
    } catch (error) {
      next(error);
    }
  });
}

module.exports = router;
