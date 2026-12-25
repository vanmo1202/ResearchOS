/**
 * Dịch vụ xử lý luồng nghiên cứu đồng bộ (legacy Workflow 1 & Workflow 2):
 * - Workflow 1 (`createResearchRequest`): lưu yêu cầu nghiên cứu, gọi Gemini lập kế hoạch và lưu `plans`.
 * - Workflow 2 (`searchAndCollect`): tìm nguồn Tavily theo truy vấn, lọc theo chủ đề, đọc nội dung trang,
 *   dịch sang tiếng Việt (có dùng lại cache dịch cũ theo hash) và lưu vào bảng `sources`.
 */

const { randomUUID } = require("node:crypto");
const requestModel = require("../models/request.model");
const planModel = require("../models/plan.model");
const sourceModel = require("../models/source.model");
const llmService = require("./llm.service");
const searchService = require("./search.service");
const contentService = require("./content.service");
const relevanceService = require("./source-relevance.service");
const translationService = require("./translation.service");
const logger = require("../utils/logger");
const { normalizeSource } = require("../utils/sourceNormalizer");
const { deduplicateSources } = require("../utils/url");
const { mapWithConcurrency } = require("../utils/concurrency");
const { positiveInteger } = require("../utils/settings");
const { detectSourceLanguage } = require("../utils/language");

const NO_MATCHING_SOURCES_MESSAGE =
  "Không tìm thấy nguồn phù hợp với chủ đề và phạm vi nghiên cứu. Hãy điều chỉnh truy vấn và thử tìm lại.";

const activeSearches = new Set();

/**
 * Tạo đối tượng lỗi HTTP có gắn status code và requestId (nếu có).
 */
function createHttpError(message, status, requestId) {
  const error = new Error(message);
  error.status = status;
  if (requestId) {
    error.requestId = requestId;
  }
  return error;
}

/**
 * Tạo yêu cầu nghiên cứu mới, gọi planner sinh câu hỏi & truy vấn và lưu kế hoạch vào DB.
 * Nếu gọi planner hoặc lưu DB thất bại, cập nhật trạng thái request thành `failed` và ném lỗi HTTP 502.
 */
async function createResearchRequest(input) {
  const requestId = randomUUID();
  logger.info("Research", `Request ID: ${requestId}`);

  await requestModel.create({
    ...input,
    id: requestId,
    status: "planning",
    createdAt: new Date().toISOString(),
  });

  try {
    const plan = await llmService.generateResearchPlan(input);
    await planModel.save(requestId, plan);
    logger.info("Database", "Research plan saved");

    await requestModel.updateStatus(requestId, "planned");
    logger.info("Research", "Status: planned");

    return { requestId, topic: input.topic, status: "planned", ...plan };
  } catch (error) {
    try {
      await requestModel.updateStatus(requestId, "failed");
    } catch {
      logger.error("Database", "Could not update failed status");
    }
    logger.error("Research", `Status: failed; Request ID: ${requestId}`);

    const message = error.safePlannerError
      ? error.message
      : "Unable to generate or save research plan. Check backend configuration and try again.";
    throw createHttpError(message, 502, requestId);
  }
}

/**
 * Lấy thông tin yêu cầu nghiên cứu kèm danh sách câu hỏi và truy vấn tìm kiếm đã lưu.
 */
async function getResearchRequest(requestId) {
  const request = await requestModel.findById(requestId);
  if (!request) {
    return null;
  }
  const plan = await planModel.findByRequestId(requestId);
  return { request, ...plan };
}

/**
 * Lấy danh sách nguồn đã thu thập của một yêu cầu nghiên cứu.
 */
async function getResearchSources(requestId) {
  const request = await requestModel.findById(requestId);
  if (!request) {
    throw createHttpError("Research request not found", 404);
  }
  const sources = await sourceModel.getSourcesByRequestId(requestId);
  return { requestId, sourceCount: sources.length, sources };
}

/**
 * Neo từng truy vấn tìm kiếm vào đúng chủ đề đề bài và loại bỏ các truy vấn trùng lặp sau chuẩn hóa.
 */
function prepareQueries(request, searchQueries) {
  const seenQueries = new Set();
  const prepared = [];

  for (const item of searchQueries) {
    const anchoredQuery = relevanceService.anchorQuery(request, item.query);
    const key = relevanceService.fold(anchoredQuery);
    if (seenQueries.has(key)) {
      continue;
    }
    seenQueries.add(key);
    prepared.push({ ...item, query: anchoredQuery });
  }
  return prepared;
}

/**
 * Cập nhật bộ đếm ngôn ngữ nguồn (`viSources`, `enSources`, `unknownSources`).
 */
function recordLanguageStat(stats, language) {
  if (language === "vi") {
    stats.viSources += 1;
  } else if (language === "en") {
    stats.enSources += 1;
  } else {
    stats.unknownSources += 1;
  }
}

/**
 * Dịch danh sách nguồn sang tiếng Việt (tái sử dụng bản dịch cũ nếu nội dung không đổi)
 * và lưu dần từng nguồn đã dịch để frontend polling hiển thị tiến độ kịp thời.
 */
async function translateAndPublishSources(requestId, sources, previousSources, stats) {
  const concurrency = positiveInteger(
    "TRANSLATE_SOURCE_CONCURRENCY",
    Number(process.env.TRANSLATE_CONCURRENCY || 2),
    10,
  );

  await mapWithConcurrency(sources, concurrency, async (source) => {
    try {
      const currentHash = translationService.translationHash(source);
      const cached = previousSources.find(
        (item) =>
          item.normalizedUrl === source.normalizedUrl &&
          item.translationHash === currentHash &&
          (item.translationStatus === "complete" || item.translationStatus === "not_required"),
      );

      if (cached) {
        stats.cacheHits += 1;
        Object.assign(source, {
          titleVi: cached.titleVi,
          snippetVi: cached.snippetVi,
          contentVi: cached.contentVi,
          translationHash: currentHash,
          translationStatus: cached.translationStatus,
        });
      } else {
        const translated = await translationService.translateSourceToVietnamese(source);
        Object.assign(source, translated);
        stats.translationCalls += translated.translationCalls || 0;
        stats.rateLimitRetries += translated.rateLimitRetries || 0;
      }
    } catch {
      source.translationStatus = "failed";
      logger.warn(
        "Translate",
        "Source translation failed; original retained, Vietnamese placeholder used",
      );
    }

    await sourceModel.createSources(requestId, [source], "translating");
  });
}

/**
 * Thực thi toàn bộ Workflow 2 cho một nghiên cứu đã có kế hoạch:
 * Bước 1: Kiểm tra trạng thái & chống chạy song song cùng `requestId`.
 * Bước 2: Chạy các truy vấn tìm kiếm Tavily song song theo `SEARCH_CONCURRENCY`.
 * Bước 3: Lọc nguồn lạc đề theo metadata, khử trùng URL, đọc nội dung trang và lọc lại theo toàn văn.
 * Bước 4: Nhận diện ngôn ngữ, dịch sang tiếng Việt (dùng cache nếu có) và lưu trạng thái `collected`.
 */
async function searchAndCollect(requestId) {
  if (activeSearches.has(requestId)) {
    throw createHttpError("Research request is already searching", 409);
  }
  activeSearches.add(requestId);

  let hasStarted = false;
  const totalStartedAt = Date.now();

  try {
    // Bước 1: Kiểm tra yêu cầu và kế hoạch nghiên cứu
    const request = await requestModel.findById(requestId);
    if (!request) {
      throw createHttpError("Research request not found", 404);
    }
    const plan = await planModel.findByRequestId(requestId);
    if (plan.searchQueries.length === 0) {
      throw createHttpError("Research plan does not contain search queries", 400);
    }
    if (request.status === "planning") {
      throw createHttpError("Research plan is still being generated", 409);
    }

    hasStarted = true;
    await requestModel.updateStatus(requestId, "searching");
    logger.info("Search", `Starting search for request ${requestId}`);

    // Bước 2: Chạy các truy vấn tìm kiếm web
    const searchConcurrency = positiveInteger("SEARCH_CONCURRENCY", 4, 10);
    const searchStartedAt = Date.now();
    const queries = prepareQueries(request, plan.searchQueries);

    const batches = await mapWithConcurrency(queries, searchConcurrency, async (item, index) => {
      logger.info("Search", `Query ${index + 1}/${plan.searchQueries.length}`);
      try {
        const anchoredQuery = relevanceService.anchorQuery(request, item.query);
        const results = await searchService.searchWeb(anchoredQuery, { maxResults: 5 });
        logger.info("Search", `Found ${results.length} results`);
        return results.map((result) => normalizeSource(result, anchoredQuery)).filter(Boolean);
      } catch {
        logger.warn("Search", `Query ${index + 1} failed; continuing other queries`);
        return null;
      }
    });

    logger.info("Workflow2", `search completed in ${Date.now() - searchStartedAt}ms`);
    if (batches.every((batch) => batch === null)) {
      throw new Error("All search queries failed");
    }

    // Bước 3: Lọc metadata trước khi khử trùng URL để bản lạc đề không che khuất bản hợp lệ
    const normalizedSources = batches.filter(Boolean).flat();
    logger.info("Collect", `Normalized ${normalizedSources.length} results`);

    const candidateCount = deduplicateSources(normalizedSources).length;
    const metadataAccepted = normalizedSources.filter(
      (source) => relevanceService.evaluateSource(request, source, { phase: "metadata" }).accepted,
    );
    let sources = deduplicateSources(metadataAccepted);

    logger.info("Collect", `Deduplicated to ${sources.length} sources`);
    logger.info("Workflow2", `dedupe ${normalizedSources.length} -> ${sources.length}`);

    if (sources.length === 0) {
      throw new Error(candidateCount > 0 ? NO_MATCHING_SOURCES_MESSAGE : "No valid sources collected");
    }

    // Đọc và làm sạch nội dung trang, sau đó lọc lại theo toàn văn (eligibleSources)
    const fetchStartedAt = Date.now();
    const fetchConcurrency = positiveInteger("CONTENT_FETCH_CONCURRENCY", 5, 10);
    await mapWithConcurrency(sources, fetchConcurrency, async (source) => {
      source.content = source.content
        ? contentService.cleanContent(source.content)
        : await contentService.fetchPageContent(source.url);
    });

    sources = relevanceService.eligibleSources(request, sources);
    if (sources.length === 0) {
      throw new Error(NO_MATCHING_SOURCES_MESSAGE);
    }
    logger.info("Workflow2", `content fetch completed in ${Date.now() - fetchStartedAt}ms`);

    // Bước 4: Nhận diện ngôn ngữ, lưu bản gốc trước và dịch sang tiếng Việt
    const previousSources = await sourceModel.getSourcesByRequestId(requestId);
    const stats = {
      executedQueries: queries.length,
      candidates: candidateCount,
      rejectedSources: candidateCount - sources.length,
      viSources: 0,
      enSources: 0,
      unknownSources: 0,
      translationCalls: 0,
      cacheHits: 0,
      rateLimitRetries: 0,
    };

    for (const source of sources) {
      source.sourceLanguage = detectSourceLanguage(source);
      recordLanguageStat(stats, source.sourceLanguage);
      source.translationStatus = "pending";
    }

    await sourceModel.createSources(requestId, sources, "translating");
    const translationStartedAt = Date.now();
    await translateAndPublishSources(requestId, sources, previousSources, stats);

    logger.info(
      "Workflow2",
      `vi sources: ${stats.viSources}; en sources: ${stats.enSources}; translation calls: ${stats.translationCalls}; cache hits: ${stats.cacheHits}`,
    );
    logger.info("Workflow2", `translation completed in ${Date.now() - translationStartedAt}ms`);

    const savedSources = await sourceModel.createSources(requestId, sources);
    logger.info("Database", `Saved ${savedSources.length} sources`);
    logger.info("Research", "Status changed to collected");

    stats.totalMs = Date.now() - totalStartedAt;
    logger.info("Workflow2", `total completed in ${stats.totalMs}ms`);

    return {
      requestId,
      status: "collected",
      metrics: stats,
      queryCount: plan.searchQueries.length,
      sourceCount: savedSources.length,
      sources: savedSources,
    };
  } catch (error) {
    if (!hasStarted) {
      throw error;
    }
    try {
      await requestModel.updateStatus(requestId, "failed");
    } catch {
      logger.error("Database", "Could not update failed status");
    }
    logger.error("Research", "Status changed to failed");

    const isPublicMessage =
      error.message === "All search queries failed" ||
      error.message === "No valid sources collected" ||
      error.message.startsWith("Không tìm thấy nguồn phù hợp");
    const publicMessage = isPublicMessage
      ? error.message
      : "Search and collect failed. Check backend configuration or database.";
    throw createHttpError(publicMessage, 502, requestId);
  } finally {
    activeSearches.delete(requestId);
  }
}

module.exports = {
  createResearchRequest,
  getResearchRequest,
  searchAndCollect,
  getResearchSources,
};
