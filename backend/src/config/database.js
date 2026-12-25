/**
 * Lớp kết nối PostgreSQL trung tâm dùng chung cho cả API Server và Research Worker.
 *
 * Nhiệm vụ chính:
 * - Khởi tạo connection pool (`pg.Pool`) với giới hạn kết nối và timeout an toàn.
 * - Cấu hình type parser để dữ liệu trả về đồng nhất với các service hiện tại
 *   (BIGINT/NUMERIC -> Number an toàn, TIMESTAMPTZ -> ISO string, BOOLEAN -> 1/0, JSON/JSONB -> chuỗi).
 * - Cung cấp `run`, `get`, `all` và `transaction` sử dụng AsyncLocalStorage để các truy vấn
 *   bên trong cùng một transaction tự động dùng chung một client PostgreSQL.
 * - Dùng `pg_advisory_xact_lock` theo schema cho transaction ghi để tránh tranh chấp giữa API và Worker.
 */

const { Pool, types } = require("pg");
const { AsyncLocalStorage } = require("node:async_hooks");
const fs = require("node:fs");

// Mã OID kiểu dữ liệu nội bộ của PostgreSQL cần chuẩn hóa khi đọc
const PG_TYPE_BOOL = 16;
const PG_TYPE_INT8 = 20;
const PG_TYPE_JSON = 114;
const PG_TYPE_TIMESTAMPTZ = 1184;
const PG_TYPE_NUMERIC = 1700;
const PG_TYPE_JSONB = 3802;

const DEFAULT_POOL_MAX = 5;
const MAX_ALLOWED_POOL_SIZE = 30;
const CONNECTION_TIMEOUT_MS = 5000;
const IDLE_TIMEOUT_MS = 1000;
const STATEMENT_TIMEOUT_MS = 30000;
const IDLE_TX_TIMEOUT_MS = 30000;

// Giữ biên dữ liệu nhất quán: dịch vụ và API tiêu thụ số JS an toàn, chuỗi ISO, chuỗi JSON và cờ 0/1
types.setTypeParser(PG_TYPE_INT8, (value) => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw Error("Unsafe BIGINT result");
  }
  return parsed;
});
types.setTypeParser(PG_TYPE_NUMERIC, (value) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw Error("Invalid numeric result");
  }
  return parsed;
});
types.setTypeParser(PG_TYPE_TIMESTAMPTZ, (value) => new Date(value).toISOString());
types.setTypeParser(PG_TYPE_JSON, (value) => value);
types.setTypeParser(PG_TYPE_JSONB, (value) => value);
types.setTypeParser(PG_TYPE_BOOL, (value) => (value === "t" ? 1 : 0));

const transactionContext = new AsyncLocalStorage();
let pool;

/**
 * Khởi tạo (lần đầu) và trả về đối tượng `pg.Pool` cho PostgreSQL.
 * Đọc mật khẩu từ PGPASSWORD_FILE (nếu dùng Docker secrets) hoặc PGPASSWORD.
 *
 * @returns {import("pg").Pool} Connection pool đang hoạt động.
 */
function getPool() {
  if (!pool) {
    const password = process.env.PGPASSWORD_FILE
      ? fs.readFileSync(process.env.PGPASSWORD_FILE, "utf8").trimEnd()
      : process.env.PGPASSWORD;

    const schema = process.env.PGSCHEMA || "public";
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) {
      throw Error("Invalid PGSCHEMA");
    }

    const maxConnections = Number(process.env.PGPOOL_MAX || DEFAULT_POOL_MAX);
    if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > MAX_ALLOWED_POOL_SIZE) {
      throw Error("Invalid PGPOOL_MAX");
    }

    if (!process.env.PGDATABASE) {
      throw Error("PGDATABASE must be configured for PostgreSQL");
    }

    const sslConfig = process.env.PGSSLROOTCERT
      ? { ca: fs.readFileSync(process.env.PGSSLROOTCERT, "utf8"), rejectUnauthorized: true }
      : undefined;

    pool = new Pool({
      host: process.env.PGHOST || "127.0.0.1",
      port: Number(process.env.PGPORT || 5432),
      user: process.env.PGUSER || "researchos",
      database: process.env.PGDATABASE,
      password,
      max: maxConnections,
      options: `-c search_path=${schema},public -c timezone=UTC`,
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: IDLE_TIMEOUT_MS,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      idle_in_transaction_session_timeout: IDLE_TX_TIMEOUT_MS,
      ssl: sslConfig,
      application_name: "researchos",
    });

    pool.on("error", (error) => {
      console.error("PostgreSQL idle client:", error.code || error.name);
    });
  }
  return pool;
}

/**
 * Loại bỏ các cột kỹ thuật nội bộ (`search_vector`, `legacy_position`) khỏi dòng kết quả trước khi trả về.
 */
function stripInternalColumns(queryResult) {
  return queryResult.rows.map((row) => {
    delete row.search_vector;
    delete row.legacy_position;
    return row;
  });
}

/**
 * Bọc một PostgreSQL client hoặc pool thành giao diện truy vấn gọn gồm `run`, `get`, `all`, `query`.
 */
function createClientApi(client) {
  return {
    async run(sql, params = []) {
      const result = await client.query(sql, params);
      return { changes: result.rowCount, id: result.rows?.[0]?.id };
    },
    async get(sql, params = []) {
      const result = await client.query(sql, params);
      return stripInternalColumns(result)[0];
    },
    async all(sql, params = []) {
      const result = await client.query(sql, params);
      return stripInternalColumns(result);
    },
    query: (sql, params = []) => client.query(sql, params),
  };
}

/**
 * Lấy client của transaction hiện tại (nếu đang trong transaction) hoặc pool mặc định.
 */
function activeConnection() {
  return transactionContext.getStore() || getPool();
}

/**
 * Thực thi câu lệnh ghi (INSERT/UPDATE/DELETE).
 * Nếu gọi ngoài transaction, tự động bọc trong một transaction có khóa an toàn.
 */
function run(sql, params) {
  const activeClient = transactionContext.getStore();
  if (activeClient) {
    return createClientApi(activeClient).run(sql, params);
  }
  return transaction((tx) => tx.run(sql, params));
}

/**
 * Truy vấn đọc trả về dòng đầu tiên (hoặc undefined nếu không tìm thấy).
 */
function get(sql, params) {
  return createClientApi(activeConnection()).get(sql, params);
}

/**
 * Truy vấn đọc trả về toàn bộ danh sách dòng kết quả.
 */
function all(sql, params) {
  return createClientApi(activeConnection()).all(sql, params);
}

/**
 * Thực thi một khối công việc trong transaction PostgreSQL: tự COMMIT khi thành công,
 * tự ROLLBACK khi có lỗi và luôn trả client về pool trong `finally`.
 *
 * Lưu ý quan trọng:
 * - Không hỗ trợ transaction lồng nhau; hãy truyền đối tượng `tx` vào các hàm con.
 * - Transaction ghi dùng advisory lock theo schema để tuần tự hóa thao tác ghi giữa API và Worker;
 *   do đó tuyệt đối không gọi API bên ngoài (Gemini/Tavily) bên trong transaction.
 *
 * @param {Function} work - Hàm bất đồng bộ nhận tham số `tx`.
 * @param {{ readOnly?: boolean }} options - Tùy chọn transaction chỉ đọc (REPEATABLE READ READ ONLY).
 * @returns {Promise<any>} Giá trị trả về từ hàm `work`.
 */
async function transaction(work, { readOnly = false } = {}) {
  if (transactionContext.getStore()) {
    throw Error("Nested transaction is unsupported; pass the transaction client");
  }

  const client = await getPool().connect();
  try {
    const beginSql = readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN";
    await client.query(beginSql);

    if (!readOnly) {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('researchos:'||current_schema(),0))",
      );
    }

    const result = await transactionContext.run(client, () => work(createClientApi(client)));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Bỏ qua lỗi phụ khi rollback để giữ nguyên lỗi gốc
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Áp dụng và xác minh các file SQL migration khi khởi động ứng dụng hoặc kiểm thử.
 */
async function initializeDatabase() {
  return require("../db/migrate").migrate(getPool());
}

/**
 * Đóng toàn bộ kết nối trong pool khi tiến trình dừng.
 */
async function close() {
  if (pool) {
    const activePool = pool;
    pool = undefined;
    await activePool.end();
  }
}

module.exports = { run, get, all, transaction, initializeDatabase, getPool, close };
