require("../config/environment").loadEnvironment();

const fs = require("node:fs");
const { randomUUID } = require("node:crypto");

const { initializeDatabase, close } = require("../config/database");
const { runOnce } = require("./runner");

const HEARTBEAT_FILE_PATH = "/tmp/research-worker-heartbeat";
const HEARTBEAT_INTERVAL_MS = 10000;
const IDLE_POLL_DELAY_MS = 750;
const ERROR_RETRY_DELAY_MS = 1500;

const workerOwnerId = `worker-${process.pid}-${randomUUID()}`;
const shutdownAbortController = new AbortController();
let isStopping = false;

/**
 * Tạm dừng vòng lặp polling trong khoảng thời gian xác định.
 *
 * @param {number} durationMs Số mili-giây cần chờ.
 * @returns {Promise<void>}
 */
function sleep(durationMs) {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}

/**
 * Ghi dấu thời gian hiện tại ra file tạm để healthcheck Docker xác nhận worker còn sống.
 */
function writeWorkerHeartbeat() {
  fs.writeFileSync(HEARTBEAT_FILE_PATH, String(Date.now()));
}

for (const signalName of ["SIGINT", "SIGTERM"]) {
  process.once(signalName, () => {
    isStopping = true;
    shutdownAbortController.abort();
  });
}

/**
 * Vòng lặp xử lý hàng đợi nạp tài liệu PDF (chạy song song với hàng đợi nghiên cứu
 * để một lượt nghiên cứu kéo dài không làm nghẽn việc xử lý tài liệu PDF).
 */
async function runKnowledgeIngestionLoop() {
  while (!isStopping) {
    try {
      const processedJob = await require("../knowledge/ingestion").runOnce();
      if (!processedJob) {
        await sleep(IDLE_POLL_DELAY_MS);
      }
    } catch {
      console.error("[Knowledge] Ingestion queue unavailable; retrying");
      await sleep(ERROR_RETRY_DELAY_MS);
    }
  }
}

/**
 * Điểm khởi chạy tiến trình Worker nền của ResearchOS.
 */
async function startWorker() {
  await initializeDatabase();

  writeWorkerHeartbeat();
  setInterval(writeWorkerHeartbeat, HEARTBEAT_INTERVAL_MS).unref();

  const knowledgeLoopPromise = runKnowledgeIngestionLoop();

  while (!isStopping) {
    try {
      const processedJob = await runOnce({
        owner: workerOwnerId,
        signal: shutdownAbortController.signal,
      });
      if (!processedJob) {
        await sleep(IDLE_POLL_DELAY_MS);
      }
    } catch {
      console.error("[Worker] Database unavailable; retrying");
      await sleep(ERROR_RETRY_DELAY_MS);
    }
  }

  await knowledgeLoopPromise;
  await close();
  process.exit(0);
}

startWorker().catch(() => {
  console.error("[Worker] Startup failed");
  process.exit(1);
});
