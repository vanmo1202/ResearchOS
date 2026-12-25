const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { Transform } = require("node:stream");
const Busboy = require("busboy");

const { db, now, fail, check, document } = require("./common");
const { positiveInteger } = require("../utils/settings");

const MAX_CONCURRENT_UPLOADS = 2;
const UPLOAD_TIMEOUT_MS = 60000;
const MAX_FILENAME_LENGTH = 180;
const MAX_WORKSPACE_DOCUMENTS = 200;
const MAX_WORKSPACE_STORAGE_BYTES = 1024 * 1024 * 1024; // 1 GB
const PDF_HEADER_SIGNATURE = "%PDF-";

const STORAGE_NAME_PATTERN = /^[a-f0-9-]{36}\.(pdf|upload)$/;
const UNSAFE_FILENAME_CHARS_PATTERN = /[\x00-\x1f\x7f/\\]/;

let activeUploadCount = 0;

/**
 * Trả về thư mục gốc lưu trữ file PDF trên ổ đĩa.
 */
function root() {
  return path.resolve(
    process.env.DOCUMENT_STORAGE_PATH || path.join(__dirname, "../../data/documents"),
  );
}

/**
 * Giới hạn dung lượng tối đa (tính bằng byte) cho mỗi file PDF tải lên (mặc định 20 MB).
 */
function maxBytes() {
  return positiveInteger("DOCUMENT_MAX_MB", 20, 20) * 1024 * 1024;
}

/**
 * Tạo đường dẫn tuyệt đối an toàn trong thư mục lưu trữ từ tên file ngẫu nhiên dạng UUID.
 */
function storagePath(storageFilename) {
  check(STORAGE_NAME_PATTERN.test(storageFilename), "Invalid storage reference", 400);
  return path.join(root(), storageFilename);
}

/**
 * Ẩn các trường nội bộ (storage_name, owner_id) trước khi trả thông tin tài liệu về client.
 */
function publicDoc(documentRow) {
  const { storage_name, owner_id, ...safeFields } = documentRow;
  return safeFields;
}

/**
 * Kiểm tra tính hợp lệ của tên file PDF gốc (không chứa path traversal hay ký tự điều khiển).
 */
function validFilename(filename) {
  const isValid =
    typeof filename === "string" &&
    filename.length <= MAX_FILENAME_LENGTH &&
    !UNSAFE_FILENAME_CHARS_PATTERN.test(filename) &&
    !filename.includes("..") &&
    /\.pdf$/i.test(filename);

  check(isValid, "Invalid PDF filename");
  return filename.normalize("NFC");
}

/**
 * Nhận file PDF theo dạng stream qua Busboy, đồng thời tính mã băm SHA-256, đếm dung lượng,
 * xác minh chữ ký đầu file `%PDF-`, kiểm tra hạn mức lưu trữ và tạo job lập chỉ mục cho worker (WF02).
 * Nếu file trùng SHA-256 của cùng chủ sở hữu thì trả lại bản cũ và xóa file tạm vừa ghi.
 *
 * @param {object} req Express request chứa luồng multipart/form-data.
 * @param {string} ownerId ID người dùng đang tải file lên.
 * @returns {Promise<{document: object, jobId?: string, duplicate: boolean}>}
 */
async function upload(req, ownerId) {
  check(activeUploadCount < MAX_CONCURRENT_UPLOADS, "Upload capacity exceeded", 429);
  activeUploadCount += 1;

  const storageFilename = `${randomUUID()}.pdf`;
  const targetFilePath = storagePath(storageFilename);
  let shouldKeepFileOnDisk = false;

  try {
    await fsp.mkdir(root(), { recursive: true, mode: 0o700 });

    // Bước 1: Khởi tạo bộ phân tích multipart Busboy với giới hạn nghiêm ngặt (chỉ 1 file PDF).
    let multipartParser;
    try {
      multipartParser = Busboy({
        headers: req.headers,
        preservePath: true,
        defParamCharset: "utf8",
        limits: { fileSize: maxBytes(), files: 1, fields: 0, parts: 2 },
      });
    } catch {
      throw fail("Expected multipart/form-data with one PDF");
    }

    let originalFilename;
    let fileWritePromise;
    let uploadError;
    let totalByteSize = 0;
    let headerSignature = Buffer.alloc(0);
    const sha256Hash = createHash("sha256");

    const recordError = (error) => {
      uploadError ||= error;
    };

    multipartParser.on("file", (fieldName, fileStream, fileInfo) => {
      try {
        check(
          fieldName === "file" && fileInfo.mimeType === "application/pdf",
          "Only application/pdf is supported",
        );
        originalFilename = validFilename(fileInfo.filename);
      } catch (error) {
        recordError(error);
        fileStream.resume();
        return;
      }

      fileStream.on("limit", () => recordError(fail("PDF exceeds size limit", 413)));

      // Luồng trung gian vừa đo kích thước, vừa cập nhật SHA-256 và lấy 5 byte đầu để kiểm tra chữ ký PDF.
      const inspectionStream = new Transform({
        transform(chunk, _encoding, callback) {
          totalByteSize += chunk.length;
          sha256Hash.update(chunk);
          if (headerSignature.length < PDF_HEADER_SIGNATURE.length) {
            headerSignature = Buffer.concat([headerSignature, chunk]).subarray(
              0,
              PDF_HEADER_SIGNATURE.length,
            );
          }
          callback(null, chunk);
        },
      });

      fileWritePromise = pipeline(
        fileStream,
        inspectionStream,
        fs.createWriteStream(targetFilePath, { flags: "wx", mode: 0o600 }),
      ).catch(recordError);
    });

    for (const limitEvent of ["filesLimit", "fieldsLimit", "partsLimit"]) {
      multipartParser.on(limitEvent, () => recordError(fail("Exactly one PDF file is required")));
    }

    const abortUpload = () => multipartParser.destroy(fail("Upload aborted"));
    const uploadTimeoutTimer = setTimeout(abortUpload, UPLOAD_TIMEOUT_MS);
    req.once("aborted", abortUpload);

    try {
      await pipeline(req, multipartParser);
    } catch (error) {
      recordError(error.status ? error : fail("Malformed upload"));
    } finally {
      clearTimeout(uploadTimeoutTimer);
      req.off("aborted", abortUpload);
    }

    await fileWritePromise;
    if (uploadError) {
      throw uploadError;
    }

    // Bước 2: Xác minh file có chữ ký %PDF- hợp lệ trước khi ghi thông tin xuống PostgreSQL.
    const hasValidPdfSignature =
      originalFilename &&
      totalByteSize > PDF_HEADER_SIGNATURE.length &&
      headerSignature.toString() === PDF_HEADER_SIGNATURE;
    check(hasValidPdfSignature, "Invalid PDF signature");

    const fileSha256 = sha256Hash.digest("hex");

    // Bước 3: Kiểm tra trùng lặp theo (owner_id, sha256), hạn mức dung lượng workspace và tạo job lập chỉ mục.
    const transactionResult = await db.transaction(async (tx) => {
      const duplicateDocument = await tx.get(
        `SELECT *
         FROM documents
         WHERE owner_id = $1
           AND sha256 = $2
           AND deleted_at IS NULL`,
        [ownerId, fileSha256],
      );
      if (duplicateDocument) {
        return { document: publicDoc(duplicateDocument), duplicate: true };
      }

      const workspaceUsage = await tx.get(
        `SELECT COUNT(*) AS n, COALESCE(SUM(byte_size), 0) AS bytes
         FROM documents
         WHERE deleted_at IS NULL`,
      );
      const isWithinQuota =
        workspaceUsage.n < MAX_WORKSPACE_DOCUMENTS &&
        workspaceUsage.bytes + totalByteSize <= MAX_WORKSPACE_STORAGE_BYTES;
      check(isWithinQuota, "Workspace storage quota reached", 413);

      const documentId = randomUUID();
      const jobId = randomUUID();
      const timestamp = now();

      await tx.run(
        `INSERT INTO documents(
           id, owner_id, filename, storage_name, sha256, byte_size, status, created_at, updated_at
         )
         VALUES($1, $2, $3, $4, $5, $6, 'pending', $7, $8)`,
        [
          documentId,
          ownerId,
          originalFilename,
          storageFilename,
          fileSha256,
          totalByteSize,
          timestamp,
          timestamp,
        ],
      );

      await tx.run(
        `INSERT INTO document_ingestion_jobs(id, document_id, status, created_at, updated_at)
         VALUES($1, $2, 'pending', $3, $4)`,
        [jobId, documentId, timestamp, timestamp],
      );

      const savedDocument = await tx.get("SELECT * FROM documents WHERE id = $1", [documentId]);
      return {
        document: publicDoc(savedDocument),
        jobId,
        duplicate: false,
      };
    });

    shouldKeepFileOnDisk = !transactionResult.duplicate;
    return transactionResult;
  } finally {
    activeUploadCount -= 1;
    if (!shouldKeepFileOnDisk) {
      await fsp.unlink(targetFilePath).catch(() => {});
    }
  }
}

/**
 * Thử lập chỉ mục lại một tài liệu PDF đang ở trạng thái failed.
 *
 * @param {string} documentId UUID của tài liệu PDF.
 * @param {string} ownerId ID người dùng sở hữu.
 * @returns {Promise<{jobId: string, status: string}>}
 */
async function retry(documentId, ownerId) {
  await document(documentId, ownerId);

  return db.transaction(async (tx) => {
    const existingDoc = await tx.get(
      `SELECT *
       FROM documents
       WHERE id = $1
         AND owner_id = $2
         AND deleted_at IS NULL`,
      [documentId, ownerId],
    );
    check(existingDoc?.status === "failed", "Only failed ingestion can be retried", 409);

    const jobId = randomUUID();
    const timestamp = now();

    await tx.run(
      `UPDATE documents
       SET status = 'pending',
           error_code = NULL,
           updated_at = $1
       WHERE id = $2`,
      [timestamp, documentId],
    );

    await tx.run(
      `INSERT INTO document_ingestion_jobs(id, document_id, status, created_at, updated_at)
       VALUES($1, $2, 'pending', $3, $4)`,
      [jobId, documentId, timestamp, timestamp],
    );

    return { jobId, status: "pending" };
  });
}

/**
 * Xóa mềm một tài liệu PDF: đánh dấu deleted_at, hủy job đang chờ/chạy, xóa liên kết & trang đã trích,
 * sau đó xóa file vật lý trong thư mục storage.
 *
 * @param {string} documentId UUID của tài liệu cần xóa.
 * @param {string} ownerId ID người dùng sở hữu.
 */
async function remove(documentId, ownerId) {
  const existingDoc = await document(documentId, ownerId);

  await db.transaction(async (tx) => {
    const timestamp = now();
    await tx.run(
      `UPDATE documents
       SET deleted_at = $1,
           updated_at = $2
       WHERE id = $3 AND owner_id = $4`,
      [timestamp, timestamp, documentId, ownerId],
    );

    await tx.run(
      `UPDATE document_ingestion_jobs
       SET status = 'failed',
           error_code = 'DOCUMENT_DELETED',
           lease_until = NULL
       WHERE document_id = $1
         AND status IN ('pending', 'processing')`,
      [documentId],
    );

    await tx.run("DELETE FROM research_documents WHERE document_id = $1", [documentId]);
    await tx.run("DELETE FROM document_pages WHERE document_id = $1", [documentId]);
  });

  await fsp.unlink(storagePath(existingDoc.storage_name)).catch((error) => {
    if (error.code !== "ENOENT") {
      console.error("[Knowledge] Tombstoned PDF needs storage cleanup");
    }
  });
}

module.exports = {
  upload,
  retry,
  remove,
  root,
  storagePath,
  publicDoc,
  validFilename,
  maxBytes,
};
