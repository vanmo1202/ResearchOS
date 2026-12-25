/**
 * Controller xử lý các request HTTP của luồng nghiên cứu đồng bộ (legacy Workflow 1–4):
 * tạo yêu cầu + lập kế hoạch, tìm kiếm nguồn, phân tích bằng chứng và tạo báo cáo.
 *
 * Mọi hàm đều giữ vai trò mỏng: nhận tham số từ req, gọi service tương ứng và trả JSON chuẩn.
 */

const researchService = require("../services/research.service");
const evidenceService = require("../services/evidence.service");
const reportService = require("../services/report.service");
const logger = require("../utils/logger");

/**
 * Tạo yêu cầu nghiên cứu mới và sinh kế hoạch nghiên cứu đồng bộ (HTTP 201).
 * Đầu vào đã được middleware `validateResearch` kiểm tra và chuẩn hóa trong `req.researchInput`.
 */
async function create(req, res, next) {
  try {
    logger.info("Research", "Request received");
    const data = await researchService.createResearchRequest({
      ...req.researchInput,
      ownerId: req.owner,
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * Lấy thông tin chi tiết một yêu cầu nghiên cứu kèm kế hoạch theo ID.
 */
async function getById(req, res, next) {
  try {
    const data = await researchService.getResearchRequest(req.params.id);
    if (!data) {
      return res.status(404).json({ success: false, error: "Research request not found" });
    }
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * Thực thi tìm kiếm và thu thập nguồn web cho yêu cầu nghiên cứu.
 */
async function search(req, res, next) {
  try {
    const data = await researchService.searchAndCollect(req.params.id);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * Trả về danh sách nguồn đã thu thập của một yêu cầu nghiên cứu.
 */
async function getSources(req, res, next) {
  try {
    const data = await researchService.getResearchSources(req.params.id);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * Chạy bước phân tích trích xuất bằng chứng từ các nguồn đã thu thập.
 */
async function analyze(req, res, next) {
  try {
    const data = await evidenceService.analyze(req.params.id);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * Trả về kết quả phân tích và danh sách bằng chứng đã lưu của yêu cầu nghiên cứu.
 */
async function getEvidence(req, res, next) {
  try {
    const existingRequest = await researchService.getResearchRequest(req.params.id);
    if (!existingRequest) {
      return res.status(404).json({ success: false, error: "Research request not found" });
    }

    const analysis = await evidenceService.getAnalysis(req.params.id);
    const evidence = await evidenceService.getEvidence(req.params.id);
    res.json({
      success: true,
      data: {
        requestId: req.params.id,
        ...analysis,
        evidence,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Tạo báo cáo tổng hợp từ bằng chứng đã phân tích.
 */
async function report(req, res, next) {
  try {
    const data = await reportService.generate(req.params.id, req.body);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * Lấy báo cáo đã lưu mới nhất của yêu cầu nghiên cứu.
 */
async function getReport(req, res, next) {
  try {
    const existingRequest = await researchService.getResearchRequest(req.params.id);
    if (!existingRequest) {
      return res.status(404).json({ success: false, error: "Research request not found" });
    }

    const data = await reportService.getReport(req.params.id);
    if (!data) {
      return res.status(404).json({ success: false, error: "Report not found" });
    }
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

module.exports = { create, getById, search, getSources, analyze, getEvidence, report, getReport };
