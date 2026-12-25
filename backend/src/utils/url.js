const TRACKING_QUERY_PARAMS = new Set(["fbclid", "gclid"]);

/**
 * Chuẩn hóa URL về dạng chuẩn để so sánh trùng lặp:
 * chỉ chấp nhận http/https không chứa user:pass, bỏ fragment (#),
 * hạ chữ thường tên miền, bỏ dấu `/` thừa cuối đường dẫn, xóa tham số theo dõi (utm_*, fbclid, gclid)
 * và sắp xếp lại thứ tự query params.
 *
 * @param {string} rawUrl URL cần chuẩn hóa.
 * @returns {string|null} URL đã chuẩn hóa hoặc null nếu URL không hợp lệ.
 */
function normalizeUrl(rawUrl) {
  try {
    if (typeof rawUrl !== "string") {
      return null;
    }

    const parsedUrl = new URL(rawUrl.trim());
    const isHttp = parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:";
    if (!isHttp || parsedUrl.username || parsedUrl.password) {
      return null;
    }

    parsedUrl.hash = "";
    parsedUrl.hostname = parsedUrl.hostname.toLowerCase();
    parsedUrl.pathname = parsedUrl.pathname.replace(/\/+$/, "") || "/";

    for (const paramKey of [...parsedUrl.searchParams.keys()]) {
      const lowerKey = paramKey.toLowerCase();
      if (lowerKey.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lowerKey)) {
        parsedUrl.searchParams.delete(paramKey);
      }
    }

    parsedUrl.searchParams.sort();
    return parsedUrl.toString();
  } catch {
    return null;
  }
}

/**
 * Khử trùng lặp danh sách nguồn dựa trên URL đã chuẩn hóa.
 * Khi hai nguồn trùng URL, ưu tiên giữ bản có nội dung (content) dài hơn; nếu bằng nhau giữ bản đầu tiên.
 *
 * @param {Array<object>} sources Danh sách nguồn cần lọc.
 * @returns {Array<object>} Danh sách nguồn duy nhất.
 */
function deduplicateSources(sources) {
  const uniqueSourcesByUrl = new Map();

  for (const source of sources) {
    const normalizedKey = normalizeUrl(source.normalizedUrl || source.url);
    if (!normalizedKey) {
      continue;
    }

    const existingSource = uniqueSourcesByUrl.get(normalizedKey);
    const hasLongerContent =
      !existingSource || (source.content || "").length > (existingSource.content || "").length;

    if (hasLongerContent) {
      uniqueSourcesByUrl.set(normalizedKey, { ...source, normalizedUrl: normalizedKey });
    }
  }

  return [...uniqueSourcesByUrl.values()];
}

module.exports = { normalizeUrl, deduplicateSources };
