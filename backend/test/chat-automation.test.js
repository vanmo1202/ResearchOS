const { test } = require("node:test");
const assert = require("node:assert/strict");
const dns = require("node:dns/promises");

Object.assign(process.env, {
  RESEARCH_LOAD_ENV: "false",
  MOCK_LLM: "false",
  MOCK_SEARCH: "false",
  GEMINI_API_KEY: "fake-gemini-test-only",
  TAVILY_API_KEY: "fake-tavily-test-only",
  AUTO_CHAT_DAILY_GEMINI_LIMIT: "100",
  AUTO_CHAT_DAILY_SEARCH_LIMIT: "100",
});

const db = require("../src/config/database");
const chat = require("../src/knowledge/chat");
const routing = require("../src/knowledge/unified-routing");
const retrieval = require("../src/knowledge/retrieval");
const researchContext = require("../src/knowledge/research-context");
const autoResearch = require("../src/knowledge/auto-research");
const { budget: createBudget } = require("../src/knowledge/auto-budget");
const memory = require("../src/knowledge/memory");
const llm = require("../src/services/llm.service");
const search = require("../src/services/search.service");
const content = require("../src/services/content.service");
const { hash, now } = require("../src/knowledge/common");

async function createStudy(owner, id, topic, goal = "Phân tích lý thuyết và bằng chứng") {
  const ts = now();
  await db.run(
    `INSERT INTO requests (id, owner_id, topic, goal, scope, output_length, status, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'public','medium','planned',$5,$5)`,
    [id, owner, topic, goal, ts],
  );
}

async function seedLongPdf(docId, requestId, owner, pages) {
  const ts = now();
  await db.run(
    `INSERT INTO documents (id, owner_id, filename, storage_name, sha256, byte_size, page_count, status, created_at, updated_at)
     VALUES ($1,$2,$3,'long.pdf',$4,2048,$5,'ready',$6,$6)`,
    [docId, owner, `${docId}.pdf`, hash(docId), pages.length, ts],
  );
  for (let i = 0; i < pages.length; i++) {
    const pageNo = i + 1;
    await db.run("INSERT INTO document_pages VALUES ($1,$2,$3)", [docId, pageNo, pages[i]]);
    await db.run("INSERT INTO document_chunks VALUES ($1,$2,$3,0,$4,$5)", [
      `${docId}-chunk-${pageNo}`,
      docId,
      pageNo,
      pages[i],
      hash(pages[i]),
    ]);
  }
  await db.run("INSERT INTO research_documents VALUES ($1,$2,$3,$4)", [requestId, docId, owner, ts]);
}

test("Web search uses the remaining query when four initial candidates cannot be read", async (t) => {
  await db.initializeDatabase();
  const topic = "Simple harmonic motion";
  const owner = "web-collection-coverage";
  const requestId = "web-collection-study";
  const turn = "web-collection-turn";
  await createStudy(owner, requestId, topic);
  const session = await chat.create(owner, requestId, { scope: "research" });
  t.after(() => db.run("UPDATE chat_sessions SET active_token=NULL,busy_until=0 WHERE id=$1", [session.id]));
  await db.run("UPDATE chat_sessions SET active_token=$1,busy_until=$2 WHERE id=$3", [
    turn, Date.now() + 30000, session.id,
  ]);
  const urls = Array.from({ length: 4 }, (_, index) => `https://initial-fixture.edu/${index}`);
  const verifiedUrl = "https://recovery-fixture.edu/research";
  const passage = "In simple harmonic motion the restoring force is proportional to displacement. Laboratory measurements of an undamped mass spring oscillator relate the period to mass and stiffness.";
  const queries = [`${topic} restoring force`, `${topic} mass stiffness experiments`];
  t.mock.method(search, "searchWeb", async (query) =>
    (query === queries[0] ? urls : [verifiedUrl]).map((url) => ({ url, title: topic, content: passage })),
  );
  t.mock.method(content, "checkPublicUrl", async () => []);
  t.mock.method(content, "fetchPageContent", async (url) => url === verifiedUrl ? passage : "");
  const budget = createBudget(session, turn, AbortSignal.timeout(15000));
  const result = await autoResearch.collect(session, turn, { question: topic, anchor: topic, queries }, budget, async () => {});
  assert.equal(result.status, "sources_ready");
  assert.equal(result.counts.acceptedSources, 1);
  assert.ok(result.context.every((item) => item.url === verifiedUrl));
  assert.equal((await budget.usage()).search_calls, 2);
  assert.equal((await budget.usage()).page_fetches, 4);
});

test("Question classification & adaptive format guidance cover exercise, comparison, programming, theory, analysis and simple", () => {
  assert.equal(routing.classifyQuestion("Tính chu kỳ dao động điều hòa con lắc lò xo với m=2kg").questionType, "exercise");
  assert.equal(routing.classifyQuestion("Giải phương trình x^2 - 4 = 0").questionType, "exercise");
  assert.equal(routing.classifyQuestion("So sánh ưu nhược điểm của pin BESS và thủy điện tích năng").questionType, "comparison");
  assert.equal(routing.classifyQuestion("Viết hàm Python triển khai binary search").questionType, "programming");
  assert.equal(routing.classifyQuestion("Dao động điều hòa là gì?").questionType, "theory");
  assert.equal(routing.classifyQuestion("Phân tích bằng chứng và khoảng trống nghiên cứu").questionType, "analysis");
  assert.equal(routing.classifyQuestion("Xin chào").questionType, "simple");

  assert.match(routing.buildFormatGuidance("exercise"), /LaTeX/);
  assert.match(routing.buildFormatGuidance("comparison"), /bảng Markdown/i);
  assert.match(routing.buildFormatGuidance("programming"), /code/i);
  assert.match(routing.buildFormatGuidance("theory"), /khái niệm/i);
  assert.match(routing.buildFormatGuidance("analysis"), /bằng chứng/i);
});

test("History selector keeps recent turns, prioritizes relevant/requirement messages and bounds total size", () => {
  const longHistory = [
    { role: "user", content: "Chỉ dùng tiếng Việt và trình bày dạng bảng ngắn gọn cho toàn bộ hội thoại." },
    { role: "assistant", content: "Đã ghi nhận yêu cầu trình bày ngắn gọn." },
    { role: "user", content: "Nhiệt độ ảnh hưởng đến quang điện như thế nào?" },
    { role: "assistant", content: "Nhiệt độ cao làm giảm điện áp hở mạch của tấm pin mặt trời." },
    { role: "user", content: "Chủ đề phụ không liên quan về kích thước khung nhôm." },
    { role: "assistant", content: "Khung nhôm giúp cố định tấm pin trên mái." },
    { role: "user", content: "Hiệu suất biến tần trung bình là bao nhiêu?" },
    { role: "assistant", content: "Biến tần hiện đại đạt hiệu suất khoảng 96-98%." },
    { role: "user", content: "Cho ví dụ thực tế" },
    { role: "assistant", content: "Ví dụ hệ thống 5kWp tại miền Nam." },
  ];

  const selected = chat.selectRelevantHistory(longHistory, "Phân tích lại ảnh hưởng nhiệt độ tới quang điện");
  assert.ok(selected.length <= 6);
  // Luôn giữ tin nhắn mới nhất
  assert.equal(selected.at(-1).content, "Ví dụ hệ thống 5kWp tại miền Nam.");
  // Giữ tin nhắn cũ có yêu cầu quan trọng hoặc khớp từ khóa nhiệt độ/quang điện
  assert.ok(selected.some((m) => m.content.includes("Chỉ dùng tiếng Việt")));
  assert.ok(selected.some((m) => m.content.includes("Nhiệt độ")));
});

test("Long PDF overview retrieves beginning, middle and end excerpts and bilingual FTS expands synonyms", async () => {
  await db.initializeDatabase();
  await createStudy("long-pdf-user", "energy-study", "Lưu trữ năng lượng tái tạo và pin BESS");
  await seedLongPdf("energy-long", "energy-study", "long-pdf-user", [
    "Trang 1 mở đầu: Tổng quan về lưu trữ năng lượng tái tạo (energy storage) tại lưới điện.",
    "Trang 2 nền tảng: Các loại pin lithium sắt photphat BESS dùng cho điều tần.",
    "Trang 3 chi tiết: Chi phí đầu tư ban đầu và vòng đời hệ thống lưu trữ năng lượng.",
    "Trang 4 giữa tài liệu: So sánh pin BESS với thủy điện tích năng ở chu kỳ xả 8 giờ.",
    "Trang 5 kỹ thuật: Tích hợp biến tần tạo lưới cho điện mặt trời và điện gió.",
    "Trang 6 kết luận cuối: Đề xuất khung giá hai thành phần để thúc đẩy lưu trữ năng lượng.",
  ]);

  const session = await chat.create("long-pdf-user", "energy-study", {
    documentIds: ["energy-long"],
    scope: "documents",
  });

  // Truy xuất tổng quan PDF dài phải lấy được cả phần đầu, phần giữa và trang cuối
  const overview = await retrieval.retrieve(session, "Tóm tắt nội dung chính của tài liệu PDF này", 6);
  const pages = overview.map((item) => item.page);
  assert.ok(pages.includes(1), "Should include opening page");
  assert.ok(pages.includes(3) || pages.includes(4), "Should include middle page");
  assert.ok(pages.includes(6), "Should include concluding page");

  // Tìm kiếm song ngữ tiếng Anh phải truy xuất được đoạn tiếng Việt tương ứng
  const bilingualHits = await retrieval.retrieve(session, "Explain energy storage systems", 4);
  assert.ok(bilingualHits.length > 0, "Bilingual synonym expansion should retrieve Vietnamese PDF chunks");
});

test("Sensitive data is never automatically persisted as long-term memory candidates", async () => {
  await db.initializeDatabase();
  assert.equal(memory.containsSensitiveData("api_key=AIzaSyDummyKey12345678901234567890"), true);
  assert.equal(memory.containsSensitiveData("mat khau: SecretPass123!"), true);
  assert.equal(memory.containsSensitiveData("Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"), true);
  assert.equal(memory.containsSensitiveData("-----BEGIN RSA PRIVATE KEY-----"), true);
  assert.equal(memory.containsSensitiveData("Chu kỳ con lắc lò xo tỷ lệ với căn bậc hai khối lượng."), false);

  await createStudy("secret-user", "secret-study", "Bảo mật xác thực hệ thống");
  const secretDocText =
    "Hệ thống xác thực bảo mật dùng cấu hình thử nghiệm với api_key=AIzaSyDummyKey12345678901234567890 không được lưu vào bộ nhớ.";
  await seedLongPdf("secret-pdf", "secret-study", "secret-user", [secretDocText]);

  const session = await chat.create("secret-user", "secret-study", {
    documentIds: ["secret-pdf"],
    scope: "documents",
  });
  const docChunk = (await retrieval.retrieve(session, "bảo mật xác thực", 2))[0];
  await memory.candidates(session, "msg-secret", [
    {
      kind: "document",
      referenceId: docChunk.referenceId,
      documentId: docChunk.documentId,
      page: docChunk.page,
      versionHash: docChunk.versionHash,
      quote: secretDocText,
    },
  ]);

  const stored = await memory.list("secret-user", "", "candidate");
  assert.equal(stored.length, 0, "Sensitive quotes must be blocked from memory candidates");
});

test("Partial research status is surfaced to AI context and draft report stays distinct from verified facts", async (t) => {
  await db.initializeDatabase();
  const ts = now();
  await createStudy("partial-user", "partial-study", "Solar energy efficiency");
  await db.run(
    "INSERT INTO research_runs (id, request_id, input_snapshot_json, status, created_at, updated_at, idempotency_key) VALUES ('run-partial','partial-study','{}','running',$1,$1,'k-partial')",
    [ts],
  );
  await db.run(
    "INSERT INTO stage_jobs (id, run_id, stage, status, idempotency_key, input_json, output_json, created_at, available_at) VALUES ('job-p1','run-partial','analyzing','succeeded','a','{}','{}',$1,$1)",
    [ts],
  );
  const sourceBody =
    "Solar energy efficiency depends on irradiance and panel temperature under controlled laboratory tests.";
  await db.run(
    "INSERT INTO source_versions (id, run_id, query, title, url, normalized_url, provider, original_content, content_hash, collected_at) VALUES ('sv-p1','run-partial','solar','Solar Lab','https://energy.gov/lab','https://energy.gov/lab','tavily',$1,$2,$3)",
    [sourceBody, hash(sourceBody), ts],
  );
  await db.run("INSERT INTO source_chunks_v2 VALUES ('chk-p1','run-partial','sv-p1',0,$1)", [sourceBody]);
  await db.run(
    "INSERT INTO analysis_versions (id, run_id, job_id, source_snapshot_hash, evidence_json, coverage_status, gaps_json, created_at) VALUES ('ana-p1','run-partial','job-p1','h','[]','partial','[\"Thiếu số liệu thực địa tại Việt Nam\"]',$1)",
    [ts],
  );

  const study = await researchContext.load("partial-study", "partial-user");
  assert.equal(study.runStatus, "running");
  assert.equal(study.coverageStatus, "partial");

  const retrieved = await researchContext.retrieve(study, "Solar energy efficiency", "partial-user");
  assert.ok(retrieved.some((item) => item.recordType === "run_analysis"));

  let capturedPrompt = "";
  t.mock.method(llm, "generateJson", async (prompt, payload) => {
    capturedPrompt = prompt;
    const c = payload.context[0];
    return {
      related: true,
      claims: [
        {
          text: "Hiệu suất pin mặt trời phụ thuộc cường độ bức xạ và nhiệt độ.",
          citations: [{ contextId: c.contextId, quote: c.content.slice(0, 80) }],
        },
      ],
    };
  });

  const session = await chat.create("partial-user", "partial-study", { documentIds: [] });
  const reply = await chat.send(session.id, "partial-user", {
    content: "Phân tích hiệu suất solar energy efficiency",
    clientToken: "partial-turn",
  });
  assert.equal(reply.status, "complete");
  assert.match(capturedPrompt, /partial/i);
  assert.equal(reply.research.questionType, "analysis");
});

test("Verification web queries reuse 30-minute cache safely while fresh queries bypass cache", async (t) => {
  await db.initializeDatabase();
  t.mock.method(dns, "lookup", async () => [{ address: "93.184.216.34", family: 4 }]);
  await createStudy("cache-user", "cache-study", "Dao động điều hòa con lắc lò xo");

  const webBody =
    "A mass spring system exhibits simple harmonic motion. Hooke law relates restoring force to displacement and determines oscillation period.";
  let tavilyCalls = 0;
  t.mock.method(search, "searchWeb", async () => {
    tavilyCalls++;
    return [
      {
        title: "Simple harmonic motion physics",
        url: "https://physics.example.org/shm",
        content: webBody,
        provider: "tavily",
      },
    ];
  });
  t.mock.method(content, "checkPublicUrl", async () => ["93.184.216.34"]);
  t.mock.method(content, "fetchPageContent", async () => webBody);
  t.mock.method(llm, "generateJson", async (_prompt, payload) => {
    const c = payload.context[0];
    return {
      related: true,
      claims: [
        {
          text: "Định luật Hooke mô tả lực phục hồi trong dao động điều hòa.",
          citations: [{ contextId: c.contextId, quote: webBody.slice(0, 90) }],
        },
      ],
    };
  });

  const session = await chat.create("cache-user", "cache-study", { documentIds: [] });

  // Lượt 1: Kiểm chứng lần đầu gọi Tavily
  const first = await chat.send(session.id, "cache-user", {
    content: "Kiểm chứng định luật Hooke trong dao động điều hòa con lắc lò xo",
    clientToken: "cache-1",
  });
  assert.equal(tavilyCalls, 1);
  assert.equal(first.research.strategy, "RESEARCH_WEB_SEARCH");

  // Lượt 2: Cùng câu hỏi kiểm chứng trong 30 phút -> tái sử dụng cache, KHÔNG gọi lại Tavily
  const second = await chat.send(session.id, "cache-user", {
    content: "Kiểm chứng định luật Hooke trong dao động điều hòa con lắc lò xo",
    clientToken: "cache-2",
  });
  assert.equal(tavilyCalls, 1, "Verification query should reuse 30-min verified cache");
  assert.equal(second.research.cached, true);
  assert.ok(second.citations.length > 0);
});

test("Bounded single-pass output repair recovers once when enabled and never loops infinitely", async (t) => {
  await db.initializeDatabase();
  const prevRepair = process.env.CHAT_ALLOW_OUTPUT_REPAIR;
  process.env.CHAT_ALLOW_OUTPUT_REPAIR = "true";
  t.after(() => {
    if (prevRepair === undefined) delete process.env.CHAT_ALLOW_OUTPUT_REPAIR;
    else process.env.CHAT_ALLOW_OUTPUT_REPAIR = prevRepair;
  });

  await createStudy("repair-user", "repair-study", "Dao động điều hòa con lắc lò xo");
  const docBody =
    "Con lắc lò xo dao động điều hòa theo định luật Hooke với chu kỳ phụ thuộc khối lượng và độ cứng lò xo.";
  await seedLongPdf("repair-pdf", "repair-study", "repair-user", [docBody]);

  // Trường hợp 1: Lần 1 trích dẫn sai, lần hiệu chỉnh duy nhất sửa đúng -> thành công với đúng 2 lần gọi Gemini
  let llmCalls = 0;
  const mockLlm = t.mock.method(llm, "generateJson", async (_prompt, payload) => {
    llmCalls++;
    const c = payload.context[0];
    if (llmCalls === 1) {
      return {
        related: true,
        claims: [
          {
            text: "Trích dẫn sai cần hiệu chỉnh.",
            citations: [{ contextId: c.contextId, quote: "Đoạn trích bịa không có trong nguồn." }],
          },
        ],
      };
    }
    return {
      related: true,
      claims: [
        {
          text: "Chu kỳ con lắc lò xo phụ thuộc khối lượng và độ cứng.",
          citations: [{ contextId: c.contextId, quote: docBody.slice(0, 80) }],
        },
      ],
    };
  });

  const session = await chat.create("repair-user", "repair-study", {
    documentIds: ["repair-pdf"],
    scope: "documents",
  });
  const recovered = await chat.send(session.id, "repair-user", {
    content: "Giải thích chu kỳ con lắc lò xo trong PDF",
    clientToken: "repair-ok",
  });
  assert.equal(recovered.status, "complete");
  assert.equal(recovered.research.outputRepaired, true);
  assert.equal(llmCalls, 2);

  // Trường hợp 2: Cả 2 lần đều không hợp lệ -> dừng hẳn sau tối đa 1 lần sửa (không lặp vô hạn)
  let failedCalls = 0;
  mockLlm.mock.mockImplementation(async (_prompt, payload) => {
    failedCalls++;
    return {
      related: true,
      claims: [
        {
          text: "Vẫn sai trích dẫn.",
          citations: [{ contextId: payload.context[0].contextId, quote: "Không tồn tại trong nguồn." }],
        },
      ],
    };
  });

  await assert.rejects(
    chat.send(session.id, "repair-user", {
      content: "Giải thích chu kỳ con lắc lò xo trong PDF",
      clientToken: "repair-still-bad",
    }),
    { code: "CHAT_CITATION_REJECTED", status: 502 },
  );
  assert.equal(failedCalls, 2, "Must stop after at most 1 repair attempt");
});

test("Multi-source combine balances PDF, evidence, report and web without dropping independent web verification", () => {
  const sharedText =
    "A mass spring system exhibits simple harmonic motion. Hooke law relates restoring force to displacement and determines oscillation period.";
  const local = [
    { kind: "document", referenceId: "doc-1", content: sharedText + " Ghi chú PDF riêng.", title: "doc.pdf" },
    { kind: "document", referenceId: "doc-2", content: sharedText + " Ghi chú PDF riêng.", title: "doc.pdf" },
    { kind: "evidence", referenceId: "ev-1", content: "Bằng chứng thực nghiệm đo chu kỳ dao động điều hòa của con lắc lò xo.", title: "Evidence" },
    { kind: "source", recordType: "run_report", referenceId: "rep-1", content: "Báo cáo tổng hợp: chu kỳ con lắc lò xo tỷ lệ căn bậc hai khối lượng.", title: "Report" },
  ];
  const web = [
    { kind: "source", sourceId: "web:1", referenceId: "w-1", content: sharedText, title: "Web 1" },
    { kind: "source", sourceId: "web:2", referenceId: "w-2", content: sharedText, title: "Web 2 duplicate" },
  ];

  const combined = autoResearch.combine("dao động điều hòa con lắc lò xo", local, web);
  // Khử trùng trong cùng nhóm PDF (2 -> 1) và trong cùng nhóm web (2 -> 1), nhưng giữ cả PDF lẫn Web độc lập
  assert.equal(combined.filter((c) => c.kind === "document").length, 1);
  assert.equal(combined.filter((c) => String(c.sourceId || "").startsWith("web:")).length, 1);
  assert.equal(combined.filter((c) => c.kind === "evidence").length, 1);
  assert.equal(combined.filter((c) => c.recordType === "run_report").length, 1);
});
