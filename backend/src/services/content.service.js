/**
 * Dịch vụ tải và trích xuất nội dung văn bản công khai từ trang web (dùng `parse5` + `undici`).
 *
 * Cơ chế bảo mật (SSRF Protection):
 * - Chặn toàn bộ dải IP riêng tư, loopback, link-local, multicast (IPv4 & IPv6) qua `BlockList`.
 * - Ghim kết quả DNS (`DNS pinning`) trực tiếp vào `undici.Agent` để tránh tấn công DNS rebinding.
 * - Tự xử lý redirect thủ công (tối đa 3 bước) và kiểm tra lại địa chỉ công khai ở từng bước chuyển hướng.
 * - Giới hạn dung lượng tải tối đa 2 MiB và kiểm tra `Content-Type` (`text/html`, `text/plain`, `xhtml`).
 *
 * Hai chế độ trích xuất văn bản:
 * - Mặc định (`readPage` / `cleanContent`): lọc script/style/noscript/template, giữ văn bản gọn cho Chat/WF2.
 * - Chi tiết (`options.detailed = true` -> `readResearchPage`): ưu tiên vùng ngữ nghĩa (`article > main > section > body`),
 *   bỏ menu/footer/sidebar/quảng cáo/phần tử ẩn và giữ metadata (title, author, publishedAt, canonicalUrl) cho WF01.
 */

const { parse } = require("parse5");
const { Agent } = require("undici");
const dns = require("node:dns/promises");
const { BlockList } = require("node:net");
const logger = require("../utils/logger");
const { positiveInteger } = require("../utils/settings");
const { normalizeUrl } = require("../utils/url");
const { inspectText, accessIssue } = require("./source-quality.service");

const MAX_REDIRECT_HOPS = 3;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 30000;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

// Danh sách các dải địa chỉ IP nội bộ/đặc biệt bị cấm truy cập (chống SSRF)
const BLOCKED_SUBNETS = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 4],
  ["100.64.0.0", 10],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["240.0.0.0", 4],
]) {
  BLOCKED_SUBNETS.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
]) {
  BLOCKED_SUBNETS.addSubnet(address, prefix, "ipv6");
}

const IGNORED_TAGS = new Set(["script", "style", "noscript", "template"]);
const BLOCK_TAGS = new Set(["p", "div", "li", "br", "h1", "h2", "h3", "section", "article", "td"]);

const SITE_CHROME_TAGS = new Set([
  ...IGNORED_TAGS,
  "header",
  "footer",
  "nav",
  "aside",
  "menu",
  "button",
  "form",
  "select",
  "dialog",
  "iframe",
  "video",
  "audio",
  "svg",
  "annotation",
  "annotation-xml",
]);
const PROSE_BLOCK_TAGS = new Set([...BLOCK_TAGS, "blockquote", "pre", "tr", "th", "dd", "dt"]);
const REGION_PRIORITY = new Map([
  ["article", 3],
  ["main", 2],
  ["section", 1],
]);
const CHROME_ROLES = new Set([
  "navigation",
  "banner",
  "contentinfo",
  "complementary",
  "menu",
  "dialog",
]);
const CHROME_CLASS_PATTERN =
  /(?:^|[\s_-])(?:sidebar|site-nav|site-header|site-footer|cookie-banner|cookie-consent|ad-banner|advertisement|social-share)(?=$|[\s_-])/i;
const ACCESS_CONTAINER_PATTERN =
  /(?:^|\s)(?:paywall|paywall-overlay|access-gate|login-required|subscription-wall)(?:\s|$)/i;
const CHROME_LABEL_PATTERN =
  /^(?:sign in|log in|sign up|upload|download|share|subscribe|menu|đăng nhập|đăng ký|tải lên|tải xuống|chia sẻ)$/iu;
const LEGAL_HEADING_PATTERN =
  /^(?:terms of (?:service|use)|terms and conditions|privacy policy|điều khoản (?:dịch vụ|sử dụng)|chính sách bảo mật)(?:\s*[-–|].*)?$/iu;

/**
 * Kiểm tra URL có hợp lệ và toàn bộ địa chỉ IP phân giải từ DNS đều là địa chỉ công khai hay không.
 *
 * @param {string} url - URL cần kiểm tra trước khi tải.
 * @returns {Promise<Array<{ address: string, family: number }>>} Danh sách địa chỉ IP công khai đã kiểm định.
 */
async function checkPublicUrl(url) {
  if (!normalizeUrl(url)) {
    throw new Error("Invalid page URL");
  }
  const hostname = new URL(url).hostname.replace(/^\[|\]$/g, "");
  const addresses = await dns.lookup(hostname, { all: true });
  const hasBlockedAddress =
    addresses.length === 0 ||
    addresses.some((entry) =>
      BLOCKED_SUBNETS.check(entry.address, entry.family === 6 ? "ipv6" : "ipv4"),
    );

  if (hasBlockedAddress) {
    throw new Error("Page URL must point to a public address");
  }
  return addresses;
}

/**
 * Trích xuất văn bản phẳng từ HTML theo đường đọc thông thường (dùng cho Chat và cleanContent).
 */
function readPage(html) {
  const pendingNodes = [parse(html)];
  const textParts = [];
  const wordBoundary = { nodeName: "#text", value: " " };

  while (pendingNodes.length > 0) {
    const node = pendingNodes.pop();
    if (IGNORED_TAGS.has(node.tagName)) {
      continue;
    }
    if (node.nodeName === "#text") {
      textParts.push(node.value);
      continue;
    }
    if (BLOCK_TAGS.has(node.tagName)) {
      pendingNodes.push(wordBoundary);
    }
    const children = node.childNodes || [];
    for (let index = children.length - 1; index >= 0; index--) {
      pendingNodes.push(children[index]);
    }
  }

  const maxChars = positiveInteger("MAX_SOURCE_CONTENT_CHARS", 20000, 1000000);
  return textParts.join("").replace(/\s+/g, " ").trim().slice(0, maxChars);
}

/**
 * Làm sạch chuỗi HTML/văn bản nguồn thành văn bản phẳng giới hạn độ dài.
 */
function cleanContent(value) {
  return typeof value === "string" ? readPage(value) : "";
}

/**
 * Đọc giá trị một thuộc tính HTML trên node `parse5`.
 */
function getAttribute(node, attributeName) {
  return node.attrs?.find((attr) => attr.name === attributeName)?.value;
}

/**
 * Trích xuất metadata cơ bản (title, canonical, author, publishedAt) từ thẻ `<head>`.
 */
function readHeadMetadata(headNode) {
  const metadata = {};
  for (const node of headNode?.childNodes || []) {
    if (node.tagName === "title") {
      metadata.title ??= (node.childNodes?.[0]?.value || "").trim().slice(0, 500);
    }
    if (
      node.tagName === "link" &&
      getAttribute(node, "rel")?.toLowerCase().split(/\s+/).includes("canonical")
    ) {
      metadata.canonical ??= getAttribute(node, "href");
    }
    if (node.tagName !== "meta") {
      continue;
    }

    const contentValue = getAttribute(node, "content")?.trim();
    if (!contentValue) {
      continue;
    }
    if (getAttribute(node, "name")?.toLowerCase() === "author") {
      metadata.author ??= contentValue.slice(0, 500);
    }
    if (
      getAttribute(node, "property")?.toLowerCase() === "article:published_time" &&
      Number.isFinite(Date.parse(contentValue))
    ) {
      metadata.publishedAt ??= contentValue.slice(0, 100);
    }
  }
  return metadata;
}

/**
 * Kiểm tra một node HTML có bị ẩn (`hidden`, `aria-hidden="true"`, `display:none`, `visibility:hidden`) không.
 */
function isHiddenNode(node) {
  const inlineStyle = getAttribute(node, "style") || "";
  return (
    getAttribute(node, "hidden") !== undefined ||
    getAttribute(node, "aria-hidden") === "true" ||
    /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(inlineStyle)
  );
}

/**
 * Duyệt cây HTML một lần cho WF01:
 * - Tách metadata từ `<head>` và lọc bỏ khối điều hướng, quảng cáo, nút, phần tử ẩn.
 * - Phát hiện sớm màn hình đăng nhập/paywall/tiêu đề điều khoản pháp lý.
 * - Ưu tiên vùng văn bản ngữ nghĩa (`article` -> `main` -> `section` -> toàn `body`),
 *   giữ nguyên từ ngữ và ký hiệu toán học.
 */
function readResearchPage(html) {
  const root = parse(html).childNodes.find((node) => node.tagName === "html");
  const metadata = readHeadMetadata(root?.childNodes.find((node) => node.tagName === "head"));
  const body = root?.childNodes.find((node) => node.tagName === "body");

  const title = metadata.title || "";
  const titleIssue =
    accessIssue(title) || (LEGAL_HEADING_PATTERN.test(title) ? "BOILERPLATE_CONTENT" : null);
  if (titleIssue || !body) {
    return { ...metadata, content: "", contentIssue: titleIssue || "INSUFFICIENT_SOURCE_TEXT" };
  }

  const separator = {};
  const pendingNodes = [{ node: body, region: 0 }];
  const paragraphs = [];
  let textParts = [];
  let paragraphRegion = 0;
  let detectedIssue = null;

  function flushParagraph() {
    const text = textParts.join("").replace(/\s+/g, " ").trim();
    textParts = [];
    if (!text || CHROME_LABEL_PATTERN.test(text)) {
      return;
    }
    detectedIssue ||= accessIssue(text);
    paragraphs.push({ text, region: paragraphRegion });
  }

  while (pendingNodes.length > 0) {
    const { node, region } = pendingNodes.pop();
    if (node === separator) {
      flushParagraph();
      continue;
    }

    const idAndClass = `${getAttribute(node, "id") || ""} ${getAttribute(node, "class") || ""}`;
    if (isHiddenNode(node)) {
      continue;
    }

    const isOpenAccessWall =
      ACCESS_CONTAINER_PATTERN.test(idAndClass) &&
      (node.tagName !== "dialog" || getAttribute(node, "open") !== undefined);
    if (isOpenAccessWall) {
      detectedIssue ||= "SOURCE_ACCESS_REQUIRED";
      continue;
    }

    const isSiteChrome =
      SITE_CHROME_TAGS.has(node.tagName) ||
      CHROME_ROLES.has(getAttribute(node, "role")) ||
      CHROME_CLASS_PATTERN.test(idAndClass);
    if (isSiteChrome) {
      if (!IGNORED_TAGS.has(node.tagName)) {
        flushParagraph();
      }
      continue;
    }

    if (/^h[1-6]$/.test(node.tagName || "")) {
      flushParagraph();
      const heading = (node.childNodes || [])
        .map((child) => child.value || "")
        .join("")
        .trim();
      detectedIssue ||=
        accessIssue(heading) || (LEGAL_HEADING_PATTERN.test(heading) ? "BOILERPLATE_CONTENT" : null);
      if (node.tagName === "h1" && !metadata.title && heading) {
        metadata.title = heading.slice(0, 500);
      }
      continue;
    }

    if (node.nodeName === "#text") {
      if (region !== paragraphRegion) {
        flushParagraph();
      }
      paragraphRegion = region;
      textParts.push(node.value);
      continue;
    }

    const nextRegion = Math.max(region, REGION_PRIORITY.get(node.tagName) || 0);
    if (PROSE_BLOCK_TAGS.has(node.tagName) || nextRegion !== region) {
      flushParagraph();
      pendingNodes.push({ node: separator, region });
    }

    const children = node.childNodes || [];
    for (let index = children.length - 1; index >= 0; index--) {
      pendingNodes.push({ node: children[index], region: nextRegion });
    }
  }

  flushParagraph();
  if (detectedIssue) {
    return { ...metadata, content: "", contentIssue: detectedIssue };
  }

  // Thử lần lượt từ vùng ngữ nghĩa cao nhất (article=3) xuống toàn body (0) cho đến khi đủ chất lượng
  const maxLength = positiveInteger("MAX_SOURCE_CONTENT_CHARS", 20000, 1000000);
  for (const minimumRegion of [3, 2, 1, 0]) {
    const texts = paragraphs
      .filter((item) => item.region >= minimumRegion)
      .map((item) => item.text);
    const content = [...new Set(texts)].join(" ").slice(0, maxLength);
    detectedIssue = inspectText(content);
    if (!detectedIssue) {
      return { ...metadata, content, contentIssue: null };
    }
  }

  return { ...metadata, content: "", contentIssue: detectedIssue };
}

/**
 * Chuẩn hóa URL canonical nếu nó cùng hostname với trang hiện tại.
 */
function resolveCanonicalUrl(rawCanonical, currentUrl) {
  let canonicalUrl = normalizeUrl(currentUrl);
  if (!rawCanonical) {
    return canonicalUrl;
  }
  try {
    const candidate = new URL(rawCanonical, currentUrl);
    if (candidate.hostname === new URL(currentUrl).hostname && normalizeUrl(candidate.href)) {
      canonicalUrl = normalizeUrl(candidate.href);
    }
  } catch {
    // Bỏ qua thẻ canonical sai cú pháp URL
  }
  return canonicalUrl;
}

/**
 * Đọc response stream có giới hạn dung lượng tối đa 2 MiB để bảo vệ bộ nhớ server.
 */
async function readBoundedResponseText(response) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of response.body) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_DOWNLOAD_BYTES) {
      throw new Error("Page exceeds 2 MB limit");
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Tải nội dung trang web an toàn với giới hạn thời gian, kích thước, DNS pinning và kiểm tra redirect.
 *
 * @param {string} url - Địa chỉ trang web cần đọc.
 * @param {{ timeoutMs?: number, signal?: AbortSignal, detailed?: boolean }} options - Tùy chọn đọc.
 * @returns {Promise<string|object|null>} Chuỗi văn bản (hoặc object chi tiết nếu `detailed: true`); rỗng/null khi lỗi.
 */
async function fetchPageContent(url, options = {}) {
  logger.info("Content", "Fetching page content");
  const timeoutSignal = AbortSignal.timeout(
    options.timeoutMs ?? Number(process.env.HTTP_TIMEOUT_MS || DEFAULT_HTTP_TIMEOUT_MS),
  );
  const requestSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  try {
    let currentUrl = url;

    // Theo dõi tối đa 3 lần chuyển hướng và kiểm tra địa chỉ công khai ở từng bước
    for (let redirectCount = 0; redirectCount <= MAX_REDIRECT_HOPS; redirectCount++) {
      const verifiedAddresses = await checkPublicUrl(currentUrl);

      // Ghim kết quả DNS đã kiểm tra vào socket để tránh phân giải tên miền 2 lần
      const dispatcher = new Agent({
        connections: 1,
        connect: {
          lookup(_hostname, lookupOptions, callback) {
            if (lookupOptions.all) {
              callback(null, verifiedAddresses);
            } else {
              callback(null, verifiedAddresses[0].address, verifiedAddresses[0].family);
            }
          },
        },
      });

      let response;
      try {
        response = await fetch(currentUrl, {
          redirect: "manual",
          signal: requestSignal,
          dispatcher,
          headers: {
            "User-Agent": "AIResearchAgent/1.0 (research content collector)",
            Accept: "text/html, text/plain;q=0.9",
          },
        });

        if (REDIRECT_STATUSES.includes(response.status)) {
          const location = response.headers.get("location");
          await response.body?.cancel();
          if (!location) {
            throw new Error("Redirect missing location");
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }

        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("Page request failed");
        }

        const contentType = response.headers.get("content-type") || "";
        if (!/text\/html|text\/plain|application\/xhtml\+xml/i.test(contentType)) {
          await response.body?.cancel();
          throw new Error("Unsupported content type");
        }

        const rawHtml = await readBoundedResponseText(response);
        if (!options.detailed) {
          return readPage(rawHtml);
        }

        let extractedPage;
        if (/^text\/plain\b/i.test(contentType)) {
          const maxChars = positiveInteger("MAX_SOURCE_CONTENT_CHARS", 20000, 1000000);
          const plainContent = rawHtml.replace(/\s+/g, " ").trim().slice(0, maxChars);
          extractedPage = { content: plainContent, contentIssue: inspectText(plainContent) };
        } else {
          extractedPage = readResearchPage(rawHtml);
        }

        return {
          content: extractedPage.content,
          contentIssue: extractedPage.contentIssue,
          url: normalizeUrl(currentUrl),
          canonicalUrl: resolveCanonicalUrl(extractedPage.canonical, currentUrl),
          httpStatus: response.status,
          title: extractedPage.title || "",
          author: extractedPage.author || null,
          publishedAt: extractedPage.publishedAt || null,
          retrievedAt: new Date().toISOString(),
        };
      } finally {
        if (response?.body && !response.body.locked && typeof response.body.cancel === "function") {
          await response.body.cancel().catch(() => {});
        }
        await dispatcher.destroy();
      }
    }

    throw new Error("Too many redirects");
  } catch {
    logger.warn("Content", "Fetch failed; keeping source with empty content");
    return options.detailed ? null : "";
  }
}

module.exports = { fetchPageContent, cleanContent, checkPublicUrl };
