const { positiveInteger } = require("./settings");
// Trả hàng đợi giới hạn số request cùng lúc và khoảng cách giữa hai lần gửi.
function createGeminiLimiter({ maxConcurrent, minIntervalMs } = {}) {
  let active = 0;
  let lastStart = -Infinity;
  let timer;
  const queue = [];
  function pump() {
    clearTimeout(timer);
    if (!queue.length) return;
    const max = maxConcurrent ?? positiveInteger("GEMINI_MAX_CONCURRENT_REQUESTS", 2, 20);
    const interval = minIntervalMs ?? Number(process.env.GEMINI_MIN_INTERVAL_MS ?? 400);
    if (!Number.isInteger(interval) || interval < 0 || interval > 60000) {
      while (queue.length) queue.shift().reject(new Error("Invalid Gemini minimum interval"));
      return;
    }
    if (active >= max) return;
    const delay = lastStart + interval - performance.now();
    if (delay > 0) {
      timer = setTimeout(pump, Math.ceil(delay));
      return;
    }
    const item = queue.shift();
    active++;
    // Đo lúc bắt đầu gọi thực tế bằng đồng hồ đơn điệu để khoảng cách không lệch do microtask.
    lastStart = performance.now();
    let result;
    try {
      result = item.work();
    } catch (error) {
      result = Promise.reject(error);
    }
    Promise.resolve(result)
      .then(item.resolve, item.reject)
      .finally(() => {
        active--;
        pump();
      });
    pump();
  }
  return (work) =>
    new Promise((resolve, reject) => {
      queue.push({ work, resolve, reject });
      pump();
    });
}
const runGeminiRequest = createGeminiLimiter();
module.exports = { createGeminiLimiter, runGeminiRequest };
