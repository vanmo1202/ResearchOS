require("../config/environment").loadEnvironment();

const fs = require("node:fs");
const db = require("../config/database");

const HEARTBEAT_FILE_PATH = "/tmp/research-worker-heartbeat";
const MAX_HEARTBEAT_AGE_MS = 45000;
const REQUIRED_MIGRATION_VERSION = "002_search_and_integrity.sql";

/**
 * Script kiểm tra sức khỏe (healthcheck) cho tiến trình Worker:
 * 1. File heartbeat phải được cập nhật trong vòng 45 giây gần nhất.
 * 2. PostgreSQL phải truy vấn được và đã chạy tối thiểu migration nền tảng.
 */
async function checkWorkerHealth() {
  try {
    const heartbeatStats = fs.statSync(HEARTBEAT_FILE_PATH);
    const heartbeatAgeMs = Date.now() - heartbeatStats.mtimeMs;
    if (heartbeatAgeMs >= MAX_HEARTBEAT_AGE_MS) {
      throw new Error("stale heartbeat");
    }

    const migrationRow = await db.get(
      "SELECT version FROM postgres_schema_migrations WHERE version = $1",
      [REQUIRED_MIGRATION_VERSION],
    );
    if (!migrationRow) {
      throw new Error("missing migration");
    }
  } catch {
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}

checkWorkerHealth();
