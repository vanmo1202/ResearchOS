/**
 * Kiểm soát ngân sách tài nguyên cho AI Research Chat ở 3 cấp độ:
 * 1. Theo từng lượt chat (chat_turn_usage).
 * 2. Theo từng người dùng trong ngày (chat_daily_usage, subject = user:<ownerId>).
 * 3. Theo toàn hệ thống trong ngày (chat_daily_usage, subject = global).
 *
 * Nguyên tắc an toàn:
 * - Đặt chỗ (reserve) nguyên tử trong transaction PostgreSQL TRƯỚC khi gọi API ngoài (Gemini/Tavily).
 * - Không hoàn lại (no refund) sau các lần gọi đã gửi đi để tránh vượt chi phí khi timeout.
 * - Kiểm tra lease (active_token + busy_until) trước mỗi lần đặt chỗ để tránh lượt cũ ghi đè.
 */

const { db, fail } = require("./common");

// Hạn mức tối đa cho một lượt chat đơn lẻ
const TURN_LIMITS = Object.freeze({
  search_calls: 2,
  llm_calls: 3,
  input_bytes: 60000,
  output_tokens: 5000,
  page_fetches: 4,
});

// Hạn mức mặc định và trần bảo vệ cho biến môi trường
const DEFAULT_USER_DAILY_SEARCH = 20;
const DEFAULT_USER_DAILY_GEMINI = 30;
const MAX_USER_DAILY_CAP = 100;

const DEFAULT_GLOBAL_DAILY_SEARCH = 200;
const DEFAULT_GLOBAL_DAILY_GEMINI = 300;
const MAX_GLOBAL_DAILY_CAP = 1000;

/**
 * Đọc hạn mức số nguyên dương từ biến môi trường và chặn trần an toàn.
 *
 * @param {string} envName - Tên biến môi trường.
 * @param {number} fallback - Giá trị mặc định khi không cấu hình.
 * @param {number} ceiling - Giá trị trần tối đa cho phép.
 * @returns {number} Giá trị hạn mức hợp lệ.
 */
function readBoundedLimit(envName, fallback, ceiling) {
  const rawValue = process.env[envName];
  const parsedValue = rawValue === undefined ? fallback : Number(rawValue);
  if (!Number.isSafeInteger(parsedValue) || parsedValue < 1) {
    throw fail("Cấu hình ngân sách Auto Chat không hợp lệ.", 503);
  }
  return Math.min(parsedValue, ceiling);
}

/**
 * Trả về bảng hạn mức hiện hành cho 3 cấp: turn, user và global.
 * Được gọi cả ở API `/api/knowledge/config` lẫn trong quá trình thực thi chat.
 *
 * @returns {{ turn: object, user: object, global: object }}
 */
function limits() {
  return {
    turn: TURN_LIMITS,
    user: {
      search_calls: readBoundedLimit(
        "AUTO_CHAT_DAILY_SEARCH_LIMIT",
        DEFAULT_USER_DAILY_SEARCH,
        MAX_USER_DAILY_CAP,
      ),
      llm_calls: readBoundedLimit(
        "AUTO_CHAT_DAILY_GEMINI_LIMIT",
        DEFAULT_USER_DAILY_GEMINI,
        MAX_USER_DAILY_CAP,
      ),
      input_bytes: 600000,
      output_tokens: 50000,
      page_fetches: 80,
    },
    global: {
      search_calls: readBoundedLimit(
        "AUTO_CHAT_GLOBAL_SEARCH_LIMIT",
        DEFAULT_GLOBAL_DAILY_SEARCH,
        MAX_GLOBAL_DAILY_CAP,
      ),
      llm_calls: readBoundedLimit(
        "AUTO_CHAT_GLOBAL_GEMINI_LIMIT",
        DEFAULT_GLOBAL_DAILY_GEMINI,
        MAX_GLOBAL_DAILY_CAP,
      ),
      input_bytes: 6000000,
      output_tokens: 500000,
      page_fetches: 800,
    },
  };
}

/**
 * Xây dựng câu lệnh WHERE động theo danh sách cột khóa (tránh lặp code ở 2 bảng usage).
 *
 * @param {string[]} columns - Danh sách tên cột khóa.
 * @param {number} startIndex - Chỉ số placeholder PostgreSQL bắt đầu ($1, $2...).
 * @returns {string} Mệnh đề WHERE hợp lệ.
 */
function buildWhereClause(columns, startIndex = 1) {
  return columns.map((column, index) => `${column}=$${startIndex + index}`).join(" AND ");
}

/**
 * Khởi tạo bộ kiểm soát ngân sách gắn với một phiên chat, mã lượt (turn) và AbortSignal.
 *
 * @param {object} session - Bản ghi chat_sessions đang xử lý.
 * @param {string} turn - Mã định danh lượt chat (active_token).
 * @param {AbortSignal} signal - Tín hiệu hủy khi lượt chat quá thời gian cho phép.
 * @returns {{ check: Function, reserve: Function, usage: Function, remaining: Function, signal: AbortSignal }}
 */
function budget(session, turn, signal) {
  const activeLimits = limits();

  // Kiểm tra tín hiệu timeout/hủy trước các bước tốn tài nguyên
  const check = () => signal.throwIfAborted();

  /**
   * Đặt trước ngân sách cho một hoặc nhiều chỉ số (ví dụ: llm_calls + input_bytes + output_tokens).
   * Ném lỗi HTTP 429 (AUTO_CHAT_BUDGET_EXCEEDED) nếu bất kỳ cấp nào vượt ngưỡng.
   *
   * @param {string} metric - Tên chỉ số chính cần cộng (search_calls, llm_calls, page_fetches...).
   * @param {number} units - Số đơn vị cần đặt trước (mặc định 1).
   * @param {object} extra - Các chỉ số phụ cần cộng cùng lúc trong một transaction.
   */
  async function reserve(metric, units = 1, extra = {}) {
    check();

    // Bước 1: Kiểm tra tính hợp lệ của tất cả chỉ số yêu cầu
    const charges = { [metric]: units, ...extra };
    for (const [metricKey, amount] of Object.entries(charges)) {
      const isValidMetric = metricKey in TURN_LIMITS;
      const isValidAmount = Number.isSafeInteger(amount) && amount >= 0;
      if (!isValidMetric || !isValidAmount) {
        throw fail("Invalid budget reservation", 500);
      }
    }

    const currentDay = new Date().toISOString().slice(0, 10);
    const metricKeys = Object.keys(charges);
    const metricValues = Object.values(charges);

    // Bước 2: Chạy transaction nguyên tử kiểm tra lease, kiểm tra hạn mức và cập nhật bộ đếm
    await db.transaction(async (tx) => {
      check();

      // Đảm bảo lượt chat này vẫn đang giữ quyền xử lý (lease) hợp lệ
      const lease = await tx.get(
        "SELECT id FROM chat_sessions WHERE id=$1 AND owner_id=$2 AND active_token=$3 AND busy_until>$4",
        [session.id, session.owner_id, turn, Date.now()],
      );
      if (!lease) {
        throw fail("Lượt chat đã hết hạn. Hãy kiểm tra lịch sử.", 409);
      }

      // Tạo sẵn dòng thống kê cho lượt hiện tại nếu chưa tồn tại
      await tx.run(
        "INSERT INTO chat_turn_usage(chat_id,turn_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [session.id, turn],
      );

      const scopes = [
        {
          table: "chat_turn_usage",
          columns: ["chat_id", "turn_id"],
          args: [session.id, turn],
          max: activeLimits.turn,
        },
      ];

      const dailyTargets = [
        [`user:${session.owner_id}`, activeLimits.user],
        ["global", activeLimits.global],
      ];
      for (const [subjectKey, maxLimits] of dailyTargets) {
        await tx.run(
          "INSERT INTO chat_daily_usage(subject,day) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [subjectKey, currentDay],
        );
        scopes.push({
          table: "chat_daily_usage",
          columns: ["subject", "day"],
          args: [subjectKey, currentDay],
          max: maxLimits,
        });
      }

      // Kiểm tra vượt trần ở cả 3 cấp trước khi ghi tăng bất kỳ cấp nào
      for (const scope of scopes) {
        const whereSql = buildWhereClause(scope.columns, 1);
        const currentUsage = await tx.get(`SELECT * FROM ${scope.table} WHERE ${whereSql}`, scope.args);

        for (const [metricKey, amount] of Object.entries(charges)) {
          if (currentUsage[metricKey] + amount > scope.max[metricKey]) {
            throw fail(
              "Đã đạt ngân sách Auto Chat. Vui lòng thử lại sau hoặc tắt Internet.",
              429,
              "AUTO_CHAT_BUDGET_EXCEEDED",
            );
          }
        }
      }

      // Cập nhật cộng dồn số lượng đã dùng cho cả 3 cấp
      const setSql = metricKeys.map((key, index) => `${key}=${key}+$${index + 1}`).join(",");
      for (const scope of scopes) {
        const whereSql = buildWhereClause(scope.columns, metricKeys.length + 1);
        await tx.run(`UPDATE ${scope.table} SET ${setSql} WHERE ${whereSql}`, [
          ...metricValues,
          ...scope.args,
        ]);
      }
    });
  }

  /**
   * Đọc thống kê tài nguyên đã dùng của lượt chat hiện tại.
   */
  function usage() {
    return db.get(
      "SELECT search_calls,llm_calls,input_bytes,output_tokens,page_fetches FROM chat_turn_usage WHERE chat_id=$1 AND turn_id=$2",
      [session.id, turn],
    );
  }

  /**
   * Tính phần ngân sách còn lại của lượt chat hiện tại (dùng trước khi quyết định bước bổ sung).
   */
  async function remaining() {
    const used = (await usage()) || {
      search_calls: 0,
      llm_calls: 0,
      input_bytes: 0,
      output_tokens: 0,
      page_fetches: 0,
    };
    return {
      search_calls: Math.max(0, activeLimits.turn.search_calls - used.search_calls),
      llm_calls: Math.max(0, activeLimits.turn.llm_calls - used.llm_calls),
      input_bytes: Math.max(0, activeLimits.turn.input_bytes - used.input_bytes),
      output_tokens: Math.max(0, activeLimits.turn.output_tokens - used.output_tokens),
      page_fetches: Math.max(0, activeLimits.turn.page_fetches - used.page_fetches),
    };
  }

  return {
    check,
    reserve,
    usage,
    remaining,
    signal,
  };
}

module.exports = { budget, limits };
