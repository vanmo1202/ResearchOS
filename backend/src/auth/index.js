/**
 * Module xác thực người dùng (Authentication) và bảo vệ CSRF cho ResearchOS.
 *
 * Cơ chế bảo mật:
 * - Băm mật khẩu bằng `crypto.scrypt` kèm salt ngẫu nhiên 16 byte; đối chiếu bằng `timingSafeEqual`.
 * - Quản lý phiên đăng nhập bằng cookie `HttpOnly` (`research_session`), chỉ lưu mã băm SHA-256 của token trong PostgreSQL.
 * - Bảo vệ CSRF cho mọi request ghi (POST/PUT/PATCH/DELETE) bằng đối chiếu `Origin`/`Referer` với `FRONTEND_ORIGIN`.
 * - Áp dụng rate limit theo IP cho đăng ký, đăng nhập và đổi mật khẩu (mặc định tối đa 30 lần/15 phút).
 */

const express = require("express");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const db = require("../config/database");

const scrypt = promisify(crypto.scrypt);

const SESSION_COOKIE_NAME = "research_session";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const RATE_LIMIT_WINDOW_MS = 900000;
const DEFAULT_AUTH_RATE_LIMIT = 30;
const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_LENGTH = 128;
const MAX_EMAIL_LENGTH = 254;
const MAX_NAME_LENGTH = 100;
const SCRYPT_KEY_LENGTH = 64;
const DUMMY_PASSWORD_HASH = `${"0".repeat(32)}:${"0".repeat(128)}`;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SESSION_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

const rateLimitWindows = new Map();

/**
 * Tạo mã băm SHA-256 (hex) từ chuỗi token phiên.
 */
function hashSessionToken(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/**
 * Tạo đối tượng Error có gắn HTTP status code.
 */
function createHttpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

/**
 * Băm mật khẩu bằng scrypt kèm salt ngẫu nhiên 16 byte, định dạng `<saltHex>:<hashHex>`.
 *
 * @param {string} password - Mật khẩu gốc của người dùng.
 * @returns {Promise<string>} Chuỗi băm an toàn để lưu trong bảng users.
 */
async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derivedKey = await scrypt(password, salt, SCRYPT_KEY_LENGTH);
  return `${salt}:${derivedKey.toString("hex")}`;
}

/**
 * Kiểm tra mật khẩu nhập vào so với chuỗi băm đã lưu bằng `timingSafeEqual` (chống timing attack).
 */
async function verifyPassword(password, encodedHash) {
  const [salt, storedHex] = encodedHash.split(":");
  const actualKey = await scrypt(password, salt, SCRYPT_KEY_LENGTH);
  return crypto.timingSafeEqual(actualKey, Buffer.from(storedHex, "hex"));
}

/**
 * Kiểm tra quy tắc độ dài mật khẩu (6–128 ký tự).
 */
function validatePasswordPolicy(value) {
  if (typeof value !== "string" || value.length < MIN_PASSWORD_LENGTH || value.length > MAX_PASSWORD_LENGTH) {
    throw createHttpError("Mật khẩu cần từ 6 đến 128 ký tự.");
  }
}

/**
 * Trích xuất token phiên từ header Cookie của request.
 */
function extractSessionToken(cookieHeader) {
  const cookies = (cookieHeader || "").split(";").map((part) => part.trim());
  const sessionCookie = cookies.find((part) => part.startsWith(`${SESSION_COOKIE_NAME}=`));
  return sessionCookie ? sessionCookie.slice(SESSION_COOKIE_NAME.length + 1) : null;
}

/**
 * Middleware bảo vệ CSRF: với mọi phương thức ghi từ trình duyệt, đối chiếu `Origin`
 * (hoặc `Referer` nếu thiếu `Origin`) phải khớp chính xác `FRONTEND_ORIGIN`.
 */
function csrf(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    return next();
  }

  const allowedOrigin = process.env.FRONTEND_ORIGIN || "http://localhost:5173";
  let requestOrigin = req.get("Origin");
  if (!requestOrigin && req.get("Referer")) {
    try {
      requestOrigin = new URL(req.get("Referer")).origin;
    } catch {
      // Referer sai định dạng URL sẽ bị từ chối ở bước so sánh bên dưới
    }
  }

  if (requestOrigin !== allowedOrigin) {
    return next(createHttpError("Nguồn yêu cầu không hợp lệ.", 403));
  }
  next();
}

/**
 * Middleware xác thực phiên đăng nhập: kiểm tra token cookie trong bảng `user_sessions`
 * và trạng thái `active` của tài khoản, sau đó gắn `req.user` và `req.owner`.
 */
async function authenticate(req, res, next) {
  try {
    const token = extractSessionToken(req.headers.cookie);
    if (!token || !SESSION_TOKEN_PATTERN.test(token)) {
      throw createHttpError("Vui lòng đăng nhập.", 401);
    }

    const user = await db.get(
      `SELECT u.id, u.email, u.name, u.role, s.id AS session_id
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1
         AND s.revoked_at IS NULL
         AND s.expires_at > $2
         AND u.status = 'active'`,
      [hashSessionToken(token), new Date().toISOString()],
    );
    if (!user) {
      throw createHttpError("Phiên đăng nhập đã hết hạn.", 401);
    }

    req.user = user;
    req.owner = user.id;
    res.set("Cache-Control", "no-store");
    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Middleware giới hạn số lần thử xác thực theo IP trong cửa sổ 15 phút.
 */
function rateLimitAuth(req, res, next) {
  const currentTime = Date.now();
  for (const [ipKey, entry] of rateLimitWindows) {
    if (entry.until < currentTime) {
      rateLimitWindows.delete(ipKey);
    }
  }

  const clientIp = req.ip;
  const entry = rateLimitWindows.get(clientIp) || {
    count: 0,
    until: currentTime + RATE_LIMIT_WINDOW_MS,
  };
  rateLimitWindows.set(clientIp, entry);

  const maxAttempts = Math.max(1, Number(process.env.AUTH_RATE_LIMIT) || DEFAULT_AUTH_RATE_LIMIT);
  entry.count += 1;
  if (entry.count > maxAttempts) {
    return res.status(429).set("Retry-After", "900").json({
      success: false,
      error: "Quá nhiều lần thử. Vui lòng thử lại sau.",
    });
  }

  next();
}

/**
 * Đặt cookie phiên đăng nhập với cờ bảo mật `httpOnly`, `sameSite: lax` và `secure` theo môi trường.
 */
function setSessionCookie(res, token) {
  const isSecureCookie =
    process.env.COOKIE_SECURE === "true" ||
    (process.env.FRONTEND_ORIGIN || "").startsWith("https://") ||
    (process.env.COOKIE_SECURE !== "false" && process.env.NODE_ENV === "production");

  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureCookie,
    path: "/",
    maxAge: SESSION_TTL_MS,
  });
}

/**
 * Sinh token phiên ngẫu nhiên 32 byte, lưu bản băm vào `user_sessions` trong transaction hiện tại
 * và trả về token gốc để gửi qua cookie.
 */
async function issueSessionToken(connection, user) {
  const token = crypto.randomBytes(32).toString("hex");
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

  await connection.run(
    `INSERT INTO user_sessions (id, user_id, token_hash, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [crypto.randomUUID(), user.id, hashSessionToken(token), createdAt, expiresAt],
  );
  return token;
}

// --- Khai báo router `/api/auth` ---

const router = express.Router();
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
router.use(csrf);

// Đăng ký tài khoản mới và tự động tạo phiên đăng nhập
router.post("/register", rateLimitAuth, async (req, res) => {
  const { email, name, password } = req.body || {};
  validatePasswordPolicy(password);

  const isEmailValid =
    typeof email === "string" &&
    email.length <= MAX_EMAIL_LENGTH &&
    EMAIL_PATTERN.test(email.trim());
  const isNameValid =
    typeof name === "string" && name.trim().length > 0 && name.length <= MAX_NAME_LENGTH;

  if (!isEmailValid || !isNameValid) {
    throw createHttpError("Tên hoặc email không hợp lệ.");
  }

  const newUser = {
    id: crypto.randomUUID(),
    email: email.trim().toLowerCase(),
    name: name.trim(),
    role: "user",
  };
  const passwordHash = await hashPassword(password);
  const timestamp = new Date().toISOString();

  let sessionToken;
  try {
    sessionToken = await db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [newUser.id, newUser.email, newUser.name, passwordHash, timestamp, timestamp],
      );
      return issueSessionToken(tx, newUser);
    });
  } catch (error) {
    if (error.code === "23505") {
      throw createHttpError("Không thể tạo tài khoản với thông tin này.");
    }
    throw error;
  }

  setSessionCookie(res, sessionToken);
  res.status(201).json({ success: true, data: newUser });
});

// Đăng nhập bằng email và mật khẩu
router.post("/login", rateLimitAuth, async (req, res) => {
  const { email, password } = req.body || {};
  const hasValidShape =
    typeof email === "string" &&
    email.length <= MAX_EMAIL_LENGTH &&
    typeof password === "string" &&
    password.length <= MAX_PASSWORD_LENGTH;

  if (!hasValidShape) {
    throw createHttpError("Thông tin đăng nhập không hợp lệ.", 401);
  }

  const user = await db.get("SELECT * FROM users WHERE lower(email)=lower($1)", [email.trim()]);
  // Luôn chạy scrypt kể cả khi email không tồn tại để chống lộ email qua thời gian phản hồi
  const isPasswordMatch = await verifyPassword(password, user?.password_hash || DUMMY_PASSWORD_HASH);

  if (!user || !isPasswordMatch || user.status !== "active") {
    throw createHttpError("Thông tin đăng nhập không hợp lệ.", 401);
  }

  const sessionToken = await db.transaction(async (tx) => {
    // Kiểm tra lại snapshot mật khẩu và trạng thái bên trong khóa ghi để tránh race condition
    const latestUser = await tx.get("SELECT password_hash, status FROM users WHERE id = $1", [
      user.id,
    ]);
    if (
      !latestUser ||
      latestUser.status !== "active" ||
      latestUser.password_hash !== user.password_hash
    ) {
      throw createHttpError("Thông tin đăng nhập không hợp lệ.", 401);
    }
    return issueSessionToken(tx, user);
  });

  setSessionCookie(res, sessionToken);
  res.json({
    success: true,
    data: { id: user.id, email: user.email, name: user.name, role: user.role },
  });
});

// Lấy thông tin tài khoản hiện đang đăng nhập
router.get("/me", authenticate, (req, res) => {
  const { session_id: _sessionId, ...safeUser } = req.user;
  res.json({ success: true, data: safeUser });
});

// Đăng xuất: thu hồi phiên hiện tại trong DB và xóa cookie trình duyệt
router.post("/logout", authenticate, async (req, res) => {
  await db.run("UPDATE user_sessions SET revoked_at = $1 WHERE id = $2", [
    new Date().toISOString(),
    req.user.session_id,
  ]);
  res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
  res.json({ success: true, data: { loggedOut: true } });
});

// Đổi mật khẩu: thu hồi toàn bộ phiên cũ của tài khoản và cấp phiên mới
router.post("/change-password", rateLimitAuth, authenticate, async (req, res) => {
  const { currentPassword, password } = req.body || {};
  validatePasswordPolicy(password);
  if (typeof currentPassword !== "string" || currentPassword.length > MAX_PASSWORD_LENGTH) {
    throw createHttpError("Mật khẩu hiện tại không hợp lệ.");
  }

  const user = await db.get("SELECT password_hash FROM users WHERE id = $1", [req.owner]);
  if (!(await verifyPassword(currentPassword, user.password_hash))) {
    throw createHttpError("Mật khẩu hiện tại không hợp lệ.");
  }

  const newPasswordHash = await hashPassword(password);
  const timestamp = new Date().toISOString();

  const sessionToken = await db.transaction(async (tx) => {
    const activeRecord = await tx.get(
      `SELECT u.password_hash
       FROM users u
       JOIN user_sessions s ON s.user_id = u.id
       WHERE u.id = $1
         AND u.status = 'active'
         AND s.id = $2
         AND s.revoked_at IS NULL
         AND s.expires_at > $3`,
      [req.owner, req.user.session_id, new Date().toISOString()],
    );
    if (!activeRecord || activeRecord.password_hash !== user.password_hash) {
      throw createHttpError("Phiên đăng nhập đã thay đổi. Vui lòng đăng nhập lại.", 401);
    }

    await tx.run("UPDATE users SET password_hash = $1, updated_at = $2 WHERE id = $3", [
      newPasswordHash,
      timestamp,
      req.owner,
    ]);
    await tx.run("UPDATE user_sessions SET revoked_at = $1 WHERE user_id = $2", [
      timestamp,
      req.owner,
    ]);
    return issueSessionToken(tx, req.user);
  });

  setSessionCookie(res, sessionToken);
  res.json({ success: true, data: { changed: true } });
});

module.exports = { router, authenticate, csrf, hashPassword };
