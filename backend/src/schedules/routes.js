const express = require("express");
const scheduleService = require("./service");

const publicRouter = express.Router();
const internalRouter = express.Router();

/**
 * Gửi phản hồi JSON thành công chuẩn của module Schedules.
 */
function sendSuccess(res, data, statusCode = 200) {
  return res.status(statusCode).json({ success: true, data });
}

/**
 * Tạo đối tượng lỗi HTTP kèm mã trạng thái.
 */
function createHttpError(message, status) {
  return Object.assign(new Error(message), { status });
}

// Các endpoint công khai (đã qua xác thực phiên đăng nhập người dùng).
publicRouter.get("/", async (req, res) => {
  sendSuccess(res, await scheduleService.list(req.owner));
});

publicRouter.post("/", async (req, res) => {
  sendSuccess(res, await scheduleService.create(req.owner, req.body), 201);
});

publicRouter.patch("/:id", async (req, res) => {
  sendSuccess(res, await scheduleService.setEnabled(req.owner, req.params.id, req.body?.enabled));
});

// Endpoint nội bộ dành cho n8n WF05 (Scheduled Research) kích hoạt chạy định kỳ.
internalRouter.post("/dispatch", async (req, res) => {
  const internalAuth = require("../auth/internal");
  const internalOwner = await internalAuth.activeUser(process.env.INTERNAL_RESEARCH_USER_ID);
  if (!internalOwner) {
    throw createHttpError("Active internal research owner required", 503);
  }

  const expectedIdempotencyKey = `${req.body?.scheduleId}:${req.body?.windowKey}`;
  if (req.get("Idempotency-Key") !== expectedIdempotencyKey) {
    throw createHttpError("Use canonical schedule window Idempotency-Key", 400);
  }

  const dispatchResult = await scheduleService.dispatch(internalOwner.id, req.body);
  sendSuccess(res, dispatchResult, 202);
});

module.exports = { publicRouter, internalRouter };
