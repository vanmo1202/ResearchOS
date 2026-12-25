/**
 * Điểm khởi chạy chính (entry point) của HTTP API Server ResearchOS (Express 5 + PostgreSQL).
 *
 * Thứ tự nạp middleware và route:
 * 1. Nạp biến môi trường và secret files (loadEnvironment).
 * 2. Cấu hình proxy tin cậy (trust proxy), CORS và giới hạn JSON body (128kb).
 * 3. Các endpoint kiểm tra sức khỏe công khai: `/`, `/health`, `/health/ready`.
 * 4. Nhóm xác thực `/api/auth` (đăng ký, đăng nhập, đăng xuất, đổi mật khẩu).
 * 5. Middleware bảo vệ toàn bộ `/api`: kiểm tra CSRF + xác thực phiên cookie.
 * 6. Các route nghiệp vụ công khai (`/api/dashboard`, `/api/analytics`, `/api/research`, `/api/chats`, `/api/documents`, `/api/memories`).
 * 7. Các route nội bộ dành cho n8n (`/internal`, `/internal/knowledge`) có xác thực bằng `INTERNAL_API_KEY`.
 * 8. Middleware xử lý lỗi thống nhất (error handler) đặt cuối cùng.
 */

require("./config/environment").loadEnvironment();

const express = require("express");
const cors = require("cors");

const { initializeDatabase, all, close } = require("./config/database");
const { expectedMigrations } = require("./db/migrate");
const researchRoutes = require("./routes/research.routes");
const runRoutes = require("./routes/run.routes");
const knowledgeRoutes = require("./knowledge/routes");
const scheduleRoutes = require("./schedules/routes");
const auth = require("./auth");
const dashboardHandler = require("./auth/dashboard");
const analyticsHandler = require("./auth/analytics");
const { researchAccess } = require("./auth/ownership");
const { internalResearchOwner } = require("./auth/internal");
const logger = require("./utils/logger");
const { getSettings } = require("./utils/settings");

const JSON_BODY_LIMIT = "128kb";
const DEFAULT_FRONTEND_ORIGIN = "http://localhost:5173";

const app = express();

// Chỉ tin cậy địa chỉ proxy được khai báo rõ trong TRUSTED_PROXY_CIDRS để lấy đúng IP client
const trustedProxies = (process.env.TRUSTED_PROXY_CIDRS || "")
  .split(",")
  .map((cidr) => cidr.trim())
  .filter(Boolean);
if (trustedProxies.length > 0) {
  app.set("trust proxy", trustedProxies);
}

// Chỉ cho phép nguồn frontend được cấu hình gọi API kèm cookie phiên đăng nhập
app.use(
  cors({
    exposedHeaders: ["Content-Disposition"],
    credentials: true,
    origin: process.env.FRONTEND_ORIGIN || DEFAULT_FRONTEND_ORIGIN,
  }),
);
app.use(express.json({ limit: JSON_BODY_LIMIT }));

// --- Các endpoint kiểm tra tình trạng dịch vụ ---

app.get("/", (req, res) => {
  res.json({
    message: "Welcome to AI Research Agent API",
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    message: "AI Research Agent Backend is running",
  });
});

let requiredMigrations;

/**
 * Kiểm tra readiness của database: đối chiếu toàn bộ phiên bản migration SQL và checksum
 * trong bảng postgres_schema_migrations chỉ bằng một truy vấn đọc.
 */
app.get("/health/ready", async (_req, res) => {
  try {
    requiredMigrations ??= expectedMigrations();
    const appliedMigrations = await all(
      `SELECT version, checksum
       FROM postgres_schema_migrations
       WHERE version = ANY($1::text[])`,
      [[...requiredMigrations.keys()]],
    );

    const hasExpectedFiles = requiredMigrations.size > 0;
    const allVersionsApplied = appliedMigrations.length === requiredMigrations.size;
    const allChecksumsMatch = appliedMigrations.every(
      ({ version, checksum }) => requiredMigrations.get(version) === checksum,
    );
    const isReady = hasExpectedFiles && allVersionsApplied && allChecksumsMatch;

    res.status(isReady ? 200 : 503).json({
      status: isReady ? "ok" : "unavailable",
      database: "postgresql",
    });
  } catch {
    res.status(503).json({ status: "unavailable", database: "postgresql" });
  }
});

// --- Gắn route xác thực, nghiệp vụ công khai và route nội bộ n8n ---

app.use("/api/auth", auth.router);
app.use("/api", auth.csrf, auth.authenticate);

app.get("/api/dashboard", dashboardHandler);
app.get("/api/analytics", analyticsHandler);
app.use("/api/research/schedules", scheduleRoutes.publicRouter);

// Mọi đường dẫn /api/research/* phải qua middleware kiểm tra chủ sở hữu trước khi vào controller
app.use("/api/research", researchAccess);
app.use("/api/research", runRoutes.router);
app.use("/api/research", researchRoutes);

// Route nội bộ cho n8n WF01/WF05: gắn tài khoản automation cố định và kiểm tra quyền sở hữu
runRoutes.internal.use("/research", internalResearchOwner, researchAccess, runRoutes.router, researchRoutes);
app.use("/internal", runRoutes.internal);

// Route không gian tri thức (PDF, AI Research Chat, Agent Memory) cho cả người dùng và n8n WF02–WF04
app.use("/api", knowledgeRoutes.router);
app.use("/internal/knowledge", knowledgeRoutes.internal);

/**
 * Xác định thông báo lỗi an toàn để trả ra HTTP API (tránh làm lộ chi tiết nội bộ với lỗi 5xx).
 *
 * @param {Error} error - Lỗi phát sinh trong quá trình xử lý request.
 * @param {number} status - Mã HTTP status tương ứng.
 * @returns {string} Thông báo lỗi an toàn.
 */
function resolveSafeErrorMessage(error, status) {
  if (error.type === "entity.parse.failed") {
    return "Invalid JSON body";
  }
  if (status === 413) {
    return "Request body too large";
  }
  const shouldHideInternalDetail = status >= 500 && !error.requestId && !error.safeKnowledge;
  if (shouldHideInternalDetail) {
    return "Internal server error";
  }
  return error.message;
}

// Middleware xử lý lỗi tập trung: luôn trả về JSON thống nhất cho mọi lỗi (kể cả JSON sai cú pháp)
app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  const status = error.status || 500;
  const message = resolveSafeErrorMessage(error, status);

  logger.error("Server", `Request failed (HTTP ${status})`);

  const body = { success: false, error: message };
  if (error.safeKnowledge && error.code) {
    body.code = error.code;
    body.stage = error.stage;
  }
  if (error.requestId) {
    body.requestId = error.requestId;
  }

  res.status(status).json(body);
});

/**
 * Khởi động server: áp dụng migration PostgreSQL trước khi mở cổng HTTP,
 * và đăng ký tín hiệu SIGTERM/SIGINT để đóng kết nối database an toàn khi dừng.
 */
async function start() {
  try {
    const settings = getSettings();
    await initializeDatabase();

    const server = await new Promise((resolve, reject) => {
      const listener = app.listen(settings.port, "0.0.0.0");
      listener.once("error", reject);
      listener.once("listening", () => {
        console.log(`Server is running at http://localhost:${listener.address().port}`);
        resolve(listener);
      });
    });

    const shutdown = () => {
      server.close(async () => {
        await close();
        process.exit(0);
      });
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    return server;
  } catch (error) {
    logger.error(
      "Server",
      `Startup failed (${error.code || "configuration or database error"}); check environment, database and PORT`,
    );
    process.exit(1);
  }
}

if (require.main === module) {
  start();
}

module.exports = { app, start };
