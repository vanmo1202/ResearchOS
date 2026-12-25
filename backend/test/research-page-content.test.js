const { test } = require("node:test");
const assert = require("node:assert/strict");
const dns = require("node:dns/promises");
const { fetchPageContent } = require("../src/services/content.service");
const { acceptContent } = require("../src/services/source-quality.service");

const input = { topic: "Dao động điều hòa" };
const content =
  "Trong dao động điều hòa của con lắc lò xo, độ dời đổi dấu khi đi qua vị trí cân bằng. Với x &lt; 0, lực phục hồi hướng về phía độ dời dương. Chu kỳ T = 2π√(m/k) khi bỏ qua ma sát.";
const quote = "Với x < 0, lực phục hồi hướng về phía độ dời dương.";
const header =
  "<title>Bài viết về dao động điều hòa</title><meta name=author content='Phòng thí nghiệm'><meta property=article:published_time content='2026-05-04'><link rel=canonical href='/papers/current'>";
const fixtureUrl = "https://research-fixture.edu/raw";

function mockPage(t, html, type = "text/html") {
  t.mock.method(dns, "lookup", async () => [{ address: "93.184.216.34", family: 4 }]);
  t.mock.method(
    global,
    "fetch",
    async () => new Response(html, { headers: { "content-type": type } }),
  );
}

test("research collector rejects website shells and access screens before scoring the topic", async (t) => {
  const fixtures = [
    [
      "menu and footer",
      `<nav>${"Dao động điều hòa Sign in Copyright Upload Download Share. ".repeat(15)}</nav><footer>Terms of Service</footer>`,
      "INSUFFICIENT_SOURCE_TEXT",
    ],
    [
      "video title only",
      "<main><h1>Dao động điều hòa và các công thức đặc biệt trong bài giảng đại học</h1><video controls></video></main>",
      "INSUFFICIENT_SOURCE_TEXT",
    ],
    [
      "sign-in wall",
      "<main><h1>Sign in to read this document</h1><p>Unlock the file</p></main>",
      "SOURCE_ACCESS_REQUIRED",
    ],
    [
      "paywall with clipped article",
      `<main><article><p>${content}</p><div class=paywall-overlay>Subscribe to continue reading</div></article></main>`,
      "SOURCE_ACCESS_REQUIRED",
    ],
    [
      "JavaScript placeholder",
      "<main><p>Please enable JavaScript to view this page.</p></main>",
      "PLACEHOLDER_CONTENT",
    ],
    [
      "CAPTCHA",
      "<main><p>Verify that you are a human to continue.</p></main>",
      "PLACEHOLDER_CONTENT",
    ],
    ["forbidden", "<main><h1>Access denied</h1></main>", "PLACEHOLDER_CONTENT"],
    ["soft 404", "<main><h1>Page not found</h1></main>", "PLACEHOLDER_CONTENT"],
    [
      "legal-only page",
      "<main><h1>Terms of Service</h1><p>Privacy Policy</p></main>",
      "BOILERPLATE_CONTENT",
    ],
  ];
  for (const [name, html, reason] of fixtures) {
    await t.test(name, async (fixtureTest) => {
      mockPage(fixtureTest, header + html);
      const page = await fetchPageContent(fixtureUrl, { detailed: true });
      assert.deepEqual(acceptContent(input, page), { accepted: false, reason });
    });
  }
});

test("a public article keeps metadata, exact mathematical text and one copy of repeated prose", async (t) => {
  const html = `${header}<header>Trang chủ và menu</header><main><article>
      <h1>Dao động điều hòa</h1><p>${content}</p><p>${content}</p>
      <section><p>Phương trình chuyển động thể hiện rằng gia tốc ngược chiều với độ dời trong mỗi chu kỳ của hệ.</p></section>
      <aside>Sign in to read other issues.</aside><div class=cookie-banner>Accept cookies</div><div hidden>HIDDEN</div>
    </article></main><footer>Copyright All rights reserved</footer>`;
  mockPage(t, html);
  const page = await fetchPageContent(fixtureUrl, { detailed: true });
  assert.equal(page.title, "Bài viết về dao động điều hòa");
  assert.equal(page.author, "Phòng thí nghiệm");
  assert.equal(page.publishedAt, "2026-05-04");
  assert.equal(page.canonicalUrl, "https://research-fixture.edu/papers/current");
  assert.ok(page.content.includes(quote));
  assert.equal(page.content.split(quote).length, 2);
  assert.ok(page.content.includes("T = 2π√(m/k)"));
  assert.ok(page.content.includes("gia tốc ngược chiều"));
  assert.doesNotMatch(page.content, /Trang chủ|Sign in|Accept cookies|HIDDEN|Copyright/);
  assert.equal(acceptContent(input, page).accepted, true);
});

test("viewer domains may provide usable public prose and text/plain keeps literal inequalities", async (t) => {
  mockPage(t, `${header}<main><section><p>${content}</p></section></main>`);
  for (const url of [
    "https://www.youtube.com/watch?v=fixture",
    "https://www.scribd.com/document/fixture",
  ]) {
    const page = await fetchPageContent(url, { detailed: true });
    assert.equal(acceptContent(input, page).accepted, true);
  }
  global.fetch.mock.mockImplementation(
    async () =>
      new Response(content.replace("&lt;", "<"), {
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
  );
  const page = await fetchPageContent(fixtureUrl, { detailed: true });
  assert.ok(page.content.includes(quote));
  assert.equal(acceptContent(input, page).accepted, true);
});
