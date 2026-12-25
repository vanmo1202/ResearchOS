const { randomUUID } = require("node:crypto");

const db = require("../config/database");
const runService = require("../services/run.service");
const { options: validateRunOptions, invalid } = require("../validators/run.validator");

const SCHEDULE_TIMEZONE = "Asia/Ho_Chi_Minh";
const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const WINDOW_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SCHEDULES_PER_USER = 10;
const MAX_CONCURRENT_PER_SCHEDULE = 3;
const MAX_REQUEST_ID_LENGTH = 100;

/**
 * Tạo đối tượng lỗi HTTP có kèm mã trạng thái.
 *
 * @param {string} message Nội dung thông báo lỗi.
 * @param {number} status Mã trạng thái HTTP.
 * @returns {Error}
 */
function createHttpError(message, status) {
  return Object.assign(new Error(message), { status });
}

/**
 * Đảm bảo dữ liệu đầu vào là một JSON object thông thường (không phải null hay mảng).
 */
function assertJsonObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("Expected JSON object");
  }
  return value;
}

/**
 * Kiểm tra định dạng UUID của scheduleId.
 */
function assertScheduleId(value) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw invalid("Invalid scheduleId");
  }
  return value;
}

/**
 * Chuyển thời điểm hiện tại thành khóa ngày YYYY-MM-DD theo múi giờ Việt Nam (Asia/Ho_Chi_Minh).
 *
 * @param {Date} [date=new Date()] Thời điểm cần định dạng.
 * @returns {string} Khóa ngày dạng YYYY-MM-DD.
 */
function windowKey(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: SCHEDULE_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/**
 * Đọc giới hạn cấu hình từ biến môi trường và kiểm tra nằm trong khoảng an toàn [1, maxAllowed].
 */
function readConfiguredLimit(envName, defaultValue, maxAllowed) {
  const parsedNumber = Number(process.env[envName] ?? defaultValue);
  if (!Number.isInteger(parsedNumber) || parsedNumber < 1 || parsedNumber > maxAllowed) {
    throw createHttpError("Invalid schedule limit configuration", 503);
  }
  return parsedNumber;
}

/**
 * Xác minh chủ sở hữu lịch nghiên cứu là tài khoản đang hoạt động (active).
 */
async function assertActiveOwner(tx, ownerId) {
  const activeUser = await tx.get(
    "SELECT id FROM users WHERE id = $1 AND status = 'active'",
    [ownerId],
  );
  if (!activeUser) {
    throw createHttpError("Active schedule owner required", 403);
  }
}

/**
 * Chuẩn hóa bản ghi bảng research_schedules sang định dạng JSON trả về cho API.
 */
function formatSchedule(scheduleRow) {
  return {
    scheduleId: scheduleRow.id,
    requestId: scheduleRow.request_id,
    enabled: Boolean(scheduleRow.enabled),
    maxConcurrent: scheduleRow.max_concurrent,
    options: JSON.parse(scheduleRow.options_json),
  };
}

/**
 * Tạo lịch nghiên cứu định kỳ mới cho một yêu cầu nghiên cứu của người dùng.
 *
 * @param {string} ownerId ID người dùng sở hữu.
 * @param {object} body Dữ liệu cấu hình lịch từ client.
 * @returns {Promise<object>} Thông tin lịch vừa tạo.
 */
async function create(ownerId, body) {
  assertJsonObject(body);

  const isInvalidRequestId =
    typeof body.requestId !== "string" ||
    body.requestId.length === 0 ||
    body.requestId.length > MAX_REQUEST_ID_LENGTH;
  if (isInvalidRequestId) {
    throw invalid("requestId required");
  }

  const validatedOptions = validateRunOptions(
    body.options === undefined ? {} : assertJsonObject(body.options),
  );
  if (validatedOptions.orchestration !== "backend") {
    throw invalid("Scheduled research requires backend orchestration");
  }

  const enabled = body.enabled ?? false;
  const maxConcurrent = body.maxConcurrent ?? 1;
  const isInvalidConfig =
    typeof enabled !== "boolean" ||
    !Number.isInteger(maxConcurrent) ||
    maxConcurrent < 1 ||
    maxConcurrent > MAX_CONCURRENT_PER_SCHEDULE;
  if (isInvalidConfig) {
    throw invalid("Invalid schedule configuration");
  }

  return db.transaction(async (tx) => {
    await assertActiveOwner(tx, ownerId);

    const ownedRequest = await tx.get(
      "SELECT id FROM requests WHERE id = $1 AND owner_id = $2",
      [body.requestId, ownerId],
    );
    if (!ownedRequest) {
      throw createHttpError("Research not found", 404);
    }

    const existingScheduleCount = await tx.get(
      "SELECT count(*) AS n FROM research_schedules WHERE owner_id = $1",
      [ownerId],
    );
    if (existingScheduleCount.n >= MAX_SCHEDULES_PER_USER) {
      throw createHttpError("Schedule count limit reached", 429);
    }

    const createdRow = await tx.get(
      `INSERT INTO research_schedules(id, owner_id, request_id, enabled, options_json, max_concurrent)
       VALUES($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        randomUUID(),
        ownerId,
        body.requestId,
        enabled,
        JSON.stringify(validatedOptions),
        maxConcurrent,
      ],
    );

    return formatSchedule(createdRow);
  });
}

/**
 * Lấy danh sách tất cả lịch nghiên cứu định kỳ của người dùng hiện tại.
 *
 * @param {string} ownerId ID người dùng.
 * @returns {Promise<Array<object>>}
 */
async function list(ownerId) {
  const rows = await db.all(
    "SELECT * FROM research_schedules WHERE owner_id = $1 ORDER BY created_at",
    [ownerId],
  );
  return rows.map(formatSchedule);
}

/**
 * Bật hoặc tắt một lịch nghiên cứu định kỳ của người dùng.
 *
 * @param {string} ownerId ID người dùng.
 * @param {string} scheduleId UUID của lịch.
 * @param {boolean} enabled Trạng thái bật/tắt mới.
 * @returns {Promise<object>} Thông tin lịch sau khi cập nhật.
 */
async function setEnabled(ownerId, scheduleId, enabled) {
  assertScheduleId(scheduleId);
  if (typeof enabled !== "boolean") {
    throw invalid("enabled must be boolean");
  }

  return db.transaction(async (tx) => {
    await assertActiveOwner(tx, ownerId);

    const updatedRow = await tx.get(
      `UPDATE research_schedules
       SET enabled = $3,
           updated_at = now()
       WHERE id = $1 AND owner_id = $2
       RETURNING *`,
      [scheduleId, ownerId, enabled],
    );
    if (!updatedRow) {
      throw createHttpError("Schedule not found", 404);
    }

    return formatSchedule(updatedRow);
  });
}

/**
 * Kiểm tra hạn mức chạy lịch theo ngày của người dùng và toàn hệ thống
 * (chạy bên trong transaction đang khóa hàng của lịch cần dispatch).
 */
async function checkDailyQuota(tx, ownerId, dispatchDay) {
  const userDailyCount = (
    await tx.get(
      `SELECT count(*) AS n
       FROM research_schedule_dispatches d
       JOIN research_schedules s ON s.id = d.schedule_id
       WHERE d.dispatch_day = $1 AND s.owner_id = $2`,
      [dispatchDay, ownerId],
    )
  ).n;

  const globalDailyCount = (
    await tx.get(
      "SELECT count(*) AS n FROM research_schedule_dispatches WHERE dispatch_day = $1",
      [dispatchDay],
    )
  ).n;

  const userDailyLimit = readConfiguredLimit("SCHEDULE_USER_DAILY_LIMIT", 5, 20);
  const globalDailyLimit = readConfiguredLimit("SCHEDULE_GLOBAL_DAILY_LIMIT", 50, 500);

  if (userDailyCount >= userDailyLimit || globalDailyCount >= globalDailyLimit) {
    throw createHttpError("Scheduled research daily quota exceeded", 429);
  }
}

/**
 * Kiểm tra giới hạn số lượng research run đang chạy đồng thời (theo người dùng và theo lịch).
 */
async function checkConcurrency(tx, ownerId, schedule) {
  const activeUserRuns = (
    await tx.get(
      `SELECT count(*) AS n
       FROM research_runs r
       JOIN requests q ON q.id = r.request_id
       WHERE q.owner_id = $1 AND r.status IN ('queued', 'running')`,
      [ownerId],
    )
  ).n;

  const activeScheduleRuns = (
    await tx.get(
      `SELECT count(*) AS n
       FROM research_schedule_dispatches d
       JOIN research_runs r ON r.id = d.run_id
       WHERE d.schedule_id = $1 AND r.status IN ('queued', 'running')`,
      [schedule.id],
    )
  ).n;

  const userConcurrencyLimit = readConfiguredLimit("SCHEDULE_USER_CONCURRENCY_LIMIT", 2, 5);

  if (activeUserRuns >= userConcurrencyLimit || activeScheduleRuns >= schedule.max_concurrent) {
    throw createHttpError("Scheduled research concurrency bound reached", 429);
  }
}

/**
 * Thực thi một lượt điều phối lịch định kỳ (WF05):
 * Nếu cặp (scheduleId, windowKey) đã từng chạy thì trả lại run cũ (idempotent),
 * ngược lại kiểm tra trạng thái bật, hạn mức ngày, giới hạn đồng thời rồi tạo run mới
 * và ghi sổ cái research_schedule_dispatches trong cùng một transaction.
 *
 * @param {string} ownerId ID tài khoản chủ sở hữu lịch.
 * @param {object} body Gồm { scheduleId, windowKey }.
 * @returns {Promise<object>} Kết quả dispatch kèm cờ replayed.
 */
async function dispatch(ownerId, body) {
  assertJsonObject(body);
  const scheduleId = assertScheduleId(body.scheduleId);

  if (typeof body.windowKey !== "string" || !WINDOW_KEY_PATTERN.test(body.windowKey)) {
    throw invalid("windowKey must be YYYY-MM-DD");
  }

  const currentDay = windowKey();

  return db.transaction(async (tx) => {
    await assertActiveOwner(tx, ownerId);

    const schedule = await tx.get(
      `SELECT s.*
       FROM research_schedules s
       JOIN requests r ON r.id = s.request_id
       WHERE s.id = $1 AND s.owner_id = $2 AND r.owner_id = $2
       FOR UPDATE OF s`,
      [scheduleId, ownerId],
    );
    if (!schedule) {
      throw createHttpError("Schedule not found", 404);
    }

    const existingDispatch = await tx.get(
      "SELECT run_id FROM research_schedule_dispatches WHERE schedule_id = $1 AND window_key = $2",
      [schedule.id, body.windowKey],
    );

    // Luôn kiểm tra và trả lại run cũ trước khi xét trạng thái bật hay hạn mức để bảo đảm tính idempotent.
    if (existingDispatch) {
      return {
        scheduleId: schedule.id,
        windowKey: body.windowKey,
        requestId: schedule.request_id,
        runId: existingDispatch.run_id,
        status: "accepted",
        replayed: true,
      };
    }

    if (!schedule.enabled) {
      throw createHttpError("Schedule disabled", 409);
    }
    if (body.windowKey !== currentDay) {
      throw invalid("Only the current Asia/Ho_Chi_Minh daily window may create a run");
    }

    await checkDailyQuota(tx, ownerId, currentDay);
    await checkConcurrency(tx, ownerId, schedule);

    const idempotencyKey = `schedule:${schedule.id}:${body.windowKey}`;
    const createdRun = await runService.createInTransaction(
      tx,
      schedule.request_id,
      JSON.parse(schedule.options_json),
      idempotencyKey,
    );

    // Giữ nguyên tiền tố SQL "INSERT INTO research_schedule_dispatches" để tương thích kiểm thử giao dịch.
    await tx.run(
      "INSERT INTO research_schedule_dispatches(schedule_id,window_key,dispatch_day,run_id) VALUES($1,$2,$3,$4)",
      [schedule.id, body.windowKey, currentDay, createdRun.id],
    );

    return {
      scheduleId: schedule.id,
      windowKey: body.windowKey,
      requestId: schedule.request_id,
      runId: createdRun.id,
      status: "accepted",
      replayed: false,
    };
  });
}

module.exports = { create, list, setEnabled, dispatch, windowKey };
