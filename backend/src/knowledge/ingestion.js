const { fork } = require("node:child_process");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const { db, hash, now, check, fail } = require("./common");
const { storagePath } = require("./documents");
const { splitContent } = require("../services/chunk.service");
const { positiveInteger } = require("../utils/settings");

const INGESTION_LEASE_MS = 90000;
const PDF_PARSE_TIMEOUT_MS = 45000;
const MAX_INGESTION_ATTEMPTS = 3;
const PDF_CHUNK_SIZE = 1200;
const PDF_CHUNK_OVERLAP = 160;
const MAX_CHUNKS_PER_PAGE = 250;
const MAX_CHUNKS_PER_DOCUMENT = 2500;
const SAFE_ERROR_CODE_PATTERN = /^[A-Z_]{1,40}$/;

/**
 * Chạy PDF.js trong một tiến trình con cô lập (giới hạn RAM 192 MB và timeout 45 giây)
 * để đọc văn bản từng trang mà không làm treo vòng lặp sự kiện của HTTP server hay Worker.
 *
 * @param {string} filePath Đường dẫn tuyệt đối đến file PDF trong storage.
 * @returns {Promise<Array<{page: number, content: string}>>} Danh sách nội dung theo từng trang.
 */
function parse(filePath) {
  return new Promise((resolve, reject) => {
    const maxPages = String(positiveInteger("DOCUMENT_MAX_PAGES", 100, 100));
    const childProcess = fork(path.join(__dirname, "pdf-child.cjs"), [filePath, maxPages], {
      execArgv: ["--max-old-space-size=192"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });

    let isSettled = false;

    function finish(error, pages) {
      if (isSettled) {
        return;
      }
      isSettled = true;
      clearTimeout(timeoutTimer);
      childProcess.kill("SIGKILL");
      if (error) {
        reject(error);
      } else {
        resolve(pages);
      }
    }

    const timeoutTimer = setTimeout(
      () => finish(fail("PDF parsing timed out", 422, "PDF_TIMEOUT")),
      PDF_PARSE_TIMEOUT_MS,
    );

    // Xả stderr để tránh đầy buffer mà không in nội dung PDF hay đường dẫn nhạy cảm ra log.
    childProcess.stderr.resume();

    childProcess.once("error", () =>
      finish(fail("Parser unavailable", 503, "PARSER_UNAVAILABLE")),
    );
    childProcess.once("exit", () => finish(fail("PDF parser exited", 422, "INVALID_PDF")));
    childProcess.once("message", (message) => {
      if (message?.error) {
        const safeCode = SAFE_ERROR_CODE_PATTERN.test(message.error)
          ? message.error
          : "INVALID_PDF";
        finish(fail("PDF cannot be indexed", 422, safeCode));
        return;
      }
      if (Array.isArray(message?.pages)) {
        finish(null, message.pages);
        return;
      }
      finish(fail("Invalid parser result", 422, "INVALID_PDF"));
    });
  });
}

/**
 * Thu hồi các job lập chỉ mục PDF bị quá hạn lease trước khi nhận job mới.
 */
async function recoverExpiredIngestionJobs(tx) {
  const expiredJobs = await tx.all(
    `SELECT *
     FROM document_ingestion_jobs
     WHERE status = 'processing'
       AND lease_until < $1`,
    [Date.now()],
  );

  for (const expiredJob of expiredJobs) {
    const nextStatus = expiredJob.attempts < MAX_INGESTION_ATTEMPTS ? "pending" : "failed";
    const timestamp = now();

    await tx.run(
      `UPDATE document_ingestion_jobs
       SET status = $1,
           lease_until = NULL,
           error_code = $2,
           updated_at = $3
       WHERE id = $4`,
      [nextStatus, "LEASE_EXPIRED", timestamp, expiredJob.id],
    );

    await tx.run(
      `UPDATE documents
       SET status = $1,
           error_code = $2,
           updated_at = $3
       WHERE id = $4 AND deleted_at IS NULL`,
      [nextStatus, "LEASE_EXPIRED", timestamp, expiredJob.document_id],
    );
  }
}

/**
 * Nhận tối đa một job lập chỉ mục PDF đang chờ (chỉ chạy 1 job PDF tại một thời điểm)
 * và cấp lease mới với số thế hệ (generation) tăng dần.
 *
 * @returns {Promise<object|null>} Bản ghi job vừa nhận hoặc null nếu không có job sẵn sàng.
 */
async function claim() {
  return db.transaction(async (tx) => {
    await recoverExpiredIngestionJobs(tx);

    const activeJob = await tx.get(
      "SELECT id FROM document_ingestion_jobs WHERE status = 'processing'",
    );
    if (activeJob) {
      return null;
    }

    const nextPendingJob = await tx.get(
      `SELECT j.*
       FROM document_ingestion_jobs j
       JOIN documents d ON d.id = j.document_id
       WHERE j.status = 'pending'
         AND d.deleted_at IS NULL
       ORDER BY j.created_at, j.legacy_position
       LIMIT 1`,
    );
    if (!nextPendingJob) {
      return null;
    }

    const timestamp = now();
    const leaseUntilMs = Date.now() + INGESTION_LEASE_MS;

    await tx.run(
      `UPDATE document_ingestion_jobs
       SET status = 'processing',
           attempts = attempts + 1,
           generation = generation + 1,
           lease_until = $1,
           updated_at = $2
       WHERE id = $3`,
      [leaseUntilMs, timestamp, nextPendingJob.id],
    );

    await tx.run(
      `UPDATE documents
       SET status = 'processing',
           error_code = NULL,
           updated_at = $1
       WHERE id = $2`,
      [timestamp, nextPendingJob.document_id],
    );

    return { ...nextPendingJob, generation: nextPendingJob.generation + 1 };
  });
}

/**
 * Xử lý trọn vẹn một job lập chỉ mục tài liệu PDF:
 * tách văn bản theo trang bằng tiến trình con, cắt chunks, xác minh lease còn hiệu lực
 * rồi lưu vào document_pages và document_chunks trong một transaction nguyên tử.
 *
 * @returns {Promise<boolean>} True nếu đã xử lý 1 job, false nếu hàng đợi rỗng.
 */
async function runOnce() {
  const job = await claim();
  if (!job) {
    return false;
  }

  console.info("[Knowledge] Ingestion started", job.id);

  try {
    const documentRow = await db.get("SELECT * FROM documents WHERE id = $1", [job.document_id]);
    const extractedPages = await parse(storagePath(documentRow.storage_name));

    const documentChunks = extractedPages.flatMap((pageEntry) =>
      splitContent(pageEntry.content, PDF_CHUNK_SIZE, PDF_CHUNK_OVERLAP, MAX_CHUNKS_PER_PAGE).map(
        (chunkContent, chunkIndex) => ({
          id: randomUUID(),
          page: pageEntry.page,
          index: chunkIndex,
          content: chunkContent,
          hash: hash(chunkContent),
        }),
      ),
    );
    check(documentChunks.length <= MAX_CHUNKS_PER_DOCUMENT, "Too many chunks", 422);

    await db.transaction(async (tx) => {
      const stillOwnsLease = await tx.get(
        `SELECT j.id
         FROM document_ingestion_jobs j
         JOIN documents d ON d.id = j.document_id
         WHERE j.id = $1
           AND j.generation = $2
           AND j.status = 'processing'
           AND j.lease_until > $3
           AND d.deleted_at IS NULL`,
        [job.id, job.generation, Date.now()],
      );
      if (!stillOwnsLease) {
        throw fail("Ingestion lease lost", 409, "LEASE_EXPIRED");
      }

      await tx.run("DELETE FROM document_pages WHERE document_id = $1", [documentRow.id]);

      for (const pageEntry of extractedPages) {
        await tx.run("INSERT INTO document_pages VALUES($1, $2, $3)", [
          documentRow.id,
          pageEntry.page,
          pageEntry.content,
        ]);
      }

      for (const chunk of documentChunks) {
        await tx.run("INSERT INTO document_chunks VALUES($1, $2, $3, $4, $5, $6)", [
          chunk.id,
          documentRow.id,
          chunk.page,
          chunk.index,
          chunk.content,
          chunk.hash,
        ]);
      }

      const timestamp = now();
      await tx.run(
        `UPDATE documents
         SET status = 'ready',
             page_count = $1,
             error_code = NULL,
             updated_at = $2
         WHERE id = $3`,
        [extractedPages.length, timestamp, documentRow.id],
      );

      await tx.run(
        `UPDATE document_ingestion_jobs
         SET status = 'ready',
             lease_until = NULL,
             error_code = NULL,
             updated_at = $1
         WHERE id = $2`,
        [timestamp, job.id],
      );
    });

    console.info("[Knowledge] Ingestion complete", job.id);
  } catch (error) {
    const safeErrorCode = SAFE_ERROR_CODE_PATTERN.test(error.code || "")
      ? error.code
      : "INGESTION_FAILED";

    await db.transaction(async (tx) => {
      const timestamp = now();
      const updateResult = await tx.run(
        `UPDATE document_ingestion_jobs
         SET status = 'failed',
             error_code = $1,
             lease_until = NULL,
             updated_at = $2
         WHERE id = $3
           AND generation = $4
           AND status = 'processing'`,
        [safeErrorCode, timestamp, job.id, job.generation],
      );

      if (updateResult.changes) {
        await tx.run(
          `UPDATE documents
           SET status = 'failed',
               error_code = $1,
               updated_at = $2
           WHERE id = $3 AND deleted_at IS NULL`,
          [safeErrorCode, timestamp, job.document_id],
        );
      }
    });

    console.error("[Knowledge] Ingestion failed", job.id, safeErrorCode);
  }

  return true;
}

module.exports = { runOnce, claim, parse };
