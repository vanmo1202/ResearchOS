const { after, test } = require("node:test");
const assert = require("node:assert/strict");
const dns = require("node:dns/promises");
const { randomUUID } = require("node:crypto");
const db = require("../src/config/database");
const runs = require("../src/services/run.service");
const runner = require("../src/workers/runner");
const provider = require("../src/providers/research.provider");
const { budgetFor } = require("../src/services/research-budget.service");

const topic = "Simple harmonic motion";
const aspects = [
  ["restoring", "How does restoring force depend on displacement?"],
  ["period", "Which parameters determine the period?"],
  ["damping", "How does damping change the decay rate?"],
  ["resonance", "When does resonance amplify the response?"],
];
const quotes = [
  "In simple harmonic motion, restoring force is proportional to displacement.",
  "The period of simple harmonic motion depends on mass and spring stiffness.",
  "With weak damping, the amplitude of simple harmonic motion decays exponentially.",
  "In simple harmonic motion, resonance amplifies the response when the forcing frequency approaches the natural frequency.",
  "For a spring in simple harmonic motion, doubling displacement doubles the restoring force.",
];
const indexById = { Q1: [0, 4], Q2: [1], Q3: [2], Q4: [3] };
const domain = "https://physics-fixture.edu/";
after(() => db.close());

function mockProviders(
  t,
  {
    gaps = false,
    recovery = false,
    genericPlan = false,
    thinPages = false,
    viewerOnly = false,
  } = {},
) {
  for (const name of ["MOCK_LLM", "MOCK_SEARCH", "GEMINI_API_KEY", "TAVILY_API_KEY"]) {
    const saved = process.env[name];
    process.env[name] = name.startsWith("MOCK_") ? "false" : "offline-fixture";
    t.after(() => {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    });
  }
  t.mock.method(dns, "lookup", async () => [{ address: "93.184.216.34", family: 4 }]);
  const bodyByUrl = new Map();
  const traffic = { searches: [], llm: 0, pageReads: [] };
  const example = (slug, quoteIds = []) => {
    const url = domain + slug;
    const distinguishingWords = Array.from(
      { length: 14 },
      (_, i) => `${slug.replaceAll("-", "")}term${i}`,
    );
    bodyByUrl.set(
      url,
      `${topic}. ${quoteIds.length ? quoteIds.map((i) => quotes[i]).join(" ") : "This background article discusses a classroom demonstration with a spring, the laboratory arrangement and observations students can make during the exercise."} ${distinguishingWords.join(" ")}.`,
    );
    return { url, title: `${topic} ${slug}` };
  };
  const missing = { url: domain + "damping-inaccessible", title: "damping" };
  const invalid = { url: "https://example.com/damping", title: "damping" };
  const video = { url: "https://www.youtube.com/watch?v=fixture", title: topic };
  const viewer = { url: "https://www.scribd.com/document/fixture", title: topic };
  const navigation =
    "Sign in Upload Download Share Copyright All rights reserved Terms of Service Privacy Policy Contact us Advertise How YouTube works Test new features.";
  const viewerNavigation =
    "Upload Download Share Print Search Browse Library Documents Help Center Sign in Create an account Subscription plans Cookie Settings Privacy Policy Terms of Use Presentation outline Carousel panel Mobile application Related titles Trending collections.";
  t.mock.method(global, "fetch", async (url, options) => {
    if (url === "https://api.tavily.com/search") {
      const { query } = JSON.parse(options.body);
      traffic.searches.push(query);
      const lower = query.toLowerCase();
      const aspect = aspects.findIndex(([term]) => lower.includes(term));
      assert.notEqual(aspect, -1, "every search must target a research question");
      let results = [];
      if (thinPages) {
        if (viewerOnly || traffic.searches.length === 1) results = [video, viewer];
        else if (traffic.searches.length === 2)
          results = [
            { ...viewer, content: "restoring force depend displacement" },
            example("lab-restoring-period", [0, 1]),
          ];
        else
          results = [
            { ...example("lab-restoring-copy", [0, 1]), content: "damping change decay rate" },
            example("lab-damping-resonance", [2, 3]),
          ];
        if (!viewerOnly && traffic.searches.length > 2)
          bodyByUrl.set(
            domain + "lab-restoring-copy",
            bodyByUrl.get(domain + "lab-restoring-period"),
          );
      } else if (!gaps) {
        results = Array.from({ length: 5 }, (_, i) =>
          example(`${aspects[aspect][0]}-${i}`, [aspect]),
        );
      } else if (aspect === 0) {
        results = [example("restoring-a", [0]), example("restoring-b", [4])];
      } else if (aspect === 1) {
        results = [example("period-a", [1])];
      } else if (aspect === 2) {
        results =
          recovery && traffic.searches.length > 4
            ? [example("damping-and-resonance", [2, 3])]
            : [missing, invalid, missing];
      } else {
        results = [example("resonance-background-a"), example("resonance-background-b")];
      }
      return Response.json({ results });
    }
    if (thinPages && (url === video.url || url === viewer.url)) {
      traffic.pageReads.push(url);
      const labels = url === viewer.url ? viewerNavigation.repeat(6) : navigation;
      const html = `<header><h1>${topic}</h1></header><nav>${labels}</nav><footer>About this website</footer>`;
      return new Response(html, { headers: { "content-type": "text/html" } });
    }
    if (url.startsWith("https://generativelanguage.googleapis.com/")) {
      traffic.llm++;
      const { messages } = JSON.parse(options.body);
      const input = JSON.parse(messages[1].content);
      let content;
      if (input.questions) {
        const evidence = input.questions.flatMap((question) =>
          question.chunks.flatMap((chunk) =>
            indexById[question.id]
              .map((i) => quotes[i])
              .filter((quote) => chunk.content.includes(quote))
              .map((quote) => ({
                questionId: question.id,
                chunkId: chunk.chunkId,
                sourceVersionId: chunk.sourceVersionId,
                originalQuote: quote,
                evidenceText: quote,
                reason: "Exact fixture passage",
              })),
          ),
        );
        if (gaps && input.questions.some((q) => q.id === "Q3")) {
          evidence.push({
            questionId: "Q3",
            chunkId: "unregistered",
            sourceVersionId: "unregistered",
          });
        }
        content = { evidence };
      } else if (input.claims) {
        content = {
          verdicts: input.claims.map((claim) => ({
            claimId: claim.claimId,
            status: claim.quote.includes(claim.claim) ? "verified" : "unsupported",
          })),
        };
      } else if (input.evidence) {
        content = {
          claims: input.evidence.map((item) => ({
            evidenceId: item.evidenceId,
            text: item.quote,
          })),
        };
      } else {
        content = {
          researchQuestions: aspects.map(([, question]) => question),
          searchQueries: aspects.map(([term]) => (genericPlan ? topic : `${topic} ${term}`)),
        };
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
    }
    assert.ok(url.startsWith(domain), "unexpected outbound request in fixture");
    traffic.pageReads.push(url);
    const text = bodyByUrl.get(url);
    return text
      ? new Response(`<article>${text}</article>`, { headers: { "content-type": "text/html" } })
      : new Response("Unavailable", { status: 503 });
  });
  return traffic;
}

async function createRun(numberOfSources, searchMore) {
  await db.initializeDatabase();
  const owner = randomUUID();
  const request = randomUUID();
  await db.run(
    "INSERT INTO users(id,email,name,password_hash,created_at,updated_at) VALUES($1,$2,'Fixture','unused',now(),now())",
    [owner, owner + "@test.invalid"],
  );
  await db.run(
    "INSERT INTO requests(id,owner_id,topic,goal,output_length) VALUES($1,$2,$3,'Explain the mechanisms and limitations','long')",
    [request, owner, topic],
  );
  return runs.create(request, { numberOfSources, searchMore, language: "en" }, "wf01-fixture");
}

async function completeRun(run, traffic, numberOfSources) {
  const calls = budgetFor({ outputLength: "long" });
  for (let step = 0; step < 12; step++) {
    if (!(await runner.runOnce())) break;
  }
  const current = await runs.requireRun(run.id);
  const progress = await runs.progress(run.request_id, run.id);
  const jobs = await db.all(
    "SELECT stage, status, output_json FROM stage_jobs WHERE run_id=$1 ORDER BY legacy_position",
    [run.id],
  );
  const analysis = await db.get(
    "SELECT evidence_json, gaps_json FROM analysis_versions WHERE run_id=$1 ORDER BY legacy_position DESC LIMIT 1",
    [run.id],
  );
  assert.ok(progress.sourceCount <= numberOfSources);
  assert.equal(current.search_calls, traffic.searches.length);
  assert.equal(current.llm_calls, traffic.llm);
  assert.ok(current.search_calls <= calls.searchCalls && current.llm_calls <= calls.llmCalls);
  assert.ok(current.current_round <= 2);
  const stats = {
    status: progress.status,
    sources: progress.sourceCount,
    evidence: progress.evidenceCount,
    questions: [...new Set(JSON.parse(analysis.evidence_json).map((e) => e.questionId))].sort(),
    searchCalls: traffic.searches.length,
    llmCalls: traffic.llm,
    round: current.current_round,
  };
  return { stats, jobs, gaps: JSON.parse(analysis.gaps_json) };
}

test("all four questions retain distinct focus even when the planner returns generic queries", async (t) => {
  mockProviders(t, { genericPlan: true });
  t.mock.method(db, "run", async () => ({ changes: 1 }));
  const plan = await provider.plan({
    input: { topic, language: "en", outputLength: "long" },
    run: { id: "planning-fixture", llm_calls: 0 },
    signal: new AbortController().signal,
    check() {},
  });
  assert.equal(plan.searchQueries.length, 4);
  for (const [index, [term]] of aspects.entries()) {
    assert.equal(plan.searchQueries[index].questionId, plan.researchQuestions[index].id);
    assert.ok(plan.searchQueries[index].query.toLowerCase().includes(term));
  }
});

test("the existing search_more round can fill Q3 and Q4 without exceeding five sources", async (t) => {
  const traffic = mockProviders(t, { gaps: true, recovery: true });
  const run = await createRun(5, true);
  const { stats, jobs, gaps } = await completeRun(run, traffic, 5);
  console.log("WF01 comparison gaps-recover", JSON.stringify(stats));
  const stages = jobs.map((j) => j.stage);
  assert.deepEqual(stages, [
    "planning",
    "collecting",
    "analyzing",
    "evaluating",
    "collecting",
    "analyzing",
    "evaluating",
    "composing",
    "verifying",
  ]);
  assert.deepEqual(stats.questions, ["Q1", "Q2", "Q3", "Q4"]);
  assert.equal(stats.sources, 5);
  assert.equal(stats.round, 1);
  assert.equal(stats.status, "completed");
  assert.deepEqual(gaps, []);
  const [first, second] = jobs
    .filter((job) => job.stage === "analyzing")
    .map((job) => JSON.parse(job.output_json).evidence);
  assert.ok(first.every((evidence) => second.some((retained) => retained.id === evidence.id)));
  assert.equal(traffic.pageReads.filter((url) => url.endsWith("damping-inaccessible")).length, 1);
  const warnings = jobs.flatMap((job) => JSON.parse(job.output_json || "{}").warnings || []);
  assert.ok(warnings.some((warning) => warning.code === "SOURCE_INACCESSIBLE"));
  assert.ok(warnings.some((warning) => warning.code === "SOURCE_URL_REJECTED"));
  assert.ok(warnings.some((warning) => warning.code === "INVALID_EVIDENCE_PROVENANCE"));
});

test("irrecoverable evidence gaps stay partial, including after supplemental searches", async (t) => {
  const traffic = mockProviders(t, { gaps: true });
  const { stats, gaps } = await completeRun(await createRun(5, true), traffic, 5);
  console.log("WF01 comparison gaps-remain", JSON.stringify(stats));
  assert.equal(stats.status, "partial");
  assert.deepEqual(
    gaps.map((gap) => gap.questionId),
    ["Q3", "Q4"],
  );
});

test("WF01 respects source selections of 5, 10, 15 and 20", async (t) => {
  for (const limit of [5, 10, 15, 20]) {
    await t.test(`${limit} sources`, async (caseTest) => {
      const traffic = mockProviders(caseTest);
      const { stats } = await completeRun(await createRun(limit, false), traffic, limit);
      console.log("WF01 comparison cap-" + limit, JSON.stringify(stats));
      assert.equal(stats.sources, limit);
      assert.deepEqual(stats.questions, ["Q1", "Q2", "Q3", "Q4"]);
      assert.equal(stats.round, 0);
      assert.equal(stats.status, "completed");
    });
  }
});

test("two-source run rejects viewer chrome and fills both slots with citable content", async (t) => {
  const traffic = mockProviders(t, { thinPages: true });
  const run = await createRun(2, true);
  assert.equal(JSON.parse(run.input_snapshot_json).numberOfSources, 2);
  const { stats, jobs } = await completeRun(run, traffic, 2);
  console.log("WF01 two-source viewer comparison", JSON.stringify(stats));
  const collections = jobs
    .filter((job) => job.stage === "collecting")
    .map((job) => JSON.parse(job.output_json));
  assert.equal(collections[0].sourceCount, 1);
  assert.equal(collections[1].sourceCount, 2);
  assert.equal(
    collections[0].warnings.filter((warning) => warning.code === "SOURCE_REJECTED").length,
    2,
  );
  assert.ok(collections[1].warnings.some((warning) => warning.code === "DUPLICATE_CONTENT"));
  assert.equal(stats.status, "completed");
  assert.deepEqual(stats.questions, ["Q1", "Q2", "Q3", "Q4"]);
  assert.equal(stats.round, 1);
  assert.ok(stats.searchCalls > 2);
  const sources = await db.all("SELECT url,original_content FROM source_versions WHERE run_id=$1", [
    run.id,
  ]);
  assert.equal(sources.length, 2);
  assert.ok(sources.every((source) => source.url.startsWith(domain)));
  assert.ok(sources.every((source) => !source.original_content.includes("Sign in")));
});

test("historical viewer-only sources remain saved and cannot trigger analyzing again", async () => {
  const run = await createRun(2, true);
  const bad = `${topic}. ${"Sign in Upload Download Share Terms of Service Privacy Policy Copyright Contact us. ".repeat(3)}`;
  await db.run(
    "UPDATE research_runs SET status='partial',current_round=1,search_calls=2,llm_calls=5,error_code='NO_VERIFIABLE_EVIDENCE' WHERE id=$1",
    [run.id],
  );
  for (const host of ["www.youtube.com", "www.scribd.com"]) {
    const id = randomUUID();
    await db.run(
      "INSERT INTO source_versions(id,run_id,query,title,url,normalized_url,provider,original_content,content_hash,collected_at) VALUES($1,$2,$3,$3,$4,$4,'tavily',$5,'fixture',now())",
      [id, run.id, topic, `https://${host}/fixture`, bad],
    );
    await db.run("INSERT INTO source_chunks_v2 VALUES ($1,$2,$3,0,$4)", [
      randomUUID(),
      run.id,
      id,
      bad,
    ]);
  }
  const progress = await runs.progress(run.request_id, run.id);
  assert.equal(progress.sourceCount, 2);
  assert.equal(progress.retry.allowed, false);
  assert.match(progress.retry.reason, /chiếm hết số chỗ/);
  await assert.rejects(runs.retry(run.id, "analyzing", "fixture-retry"), { status: 409 });
  const saved = await db.all("SELECT original_content FROM source_versions WHERE run_id=$1", [
    run.id,
  ]);
  assert.deepEqual(
    saved.map((source) => source.original_content),
    [bad, bad],
  );
});

test("viewer-only results stay partial without sending unusable chunks to Gemini", async (t) => {
  const traffic = mockProviders(t, { thinPages: true, viewerOnly: true });
  const run = await createRun(2, true);
  const { stats, jobs } = await completeRun(run, traffic, 2);
  assert.equal(stats.status, "partial");
  assert.equal(stats.sources, 0);
  assert.equal(stats.evidence, 0);
  assert.equal(stats.searchCalls, budgetFor({ outputLength: "long" }).searchCalls);
  assert.equal(stats.llmCalls, 1, "Only the plan calls Gemini when there are no eligible sources");
  for (const job of jobs.filter((item) => item.stage === "analyzing")) {
    const { warnings } = JSON.parse(job.output_json);
    assert.ok(warnings.some((warning) => warning.code === "NO_ELIGIBLE_SOURCE_CONTENT"));
  }
  const progress = await runs.progress(run.request_id, run.id);
  assert.equal(progress.lastError.code, "NO_VERIFIABLE_EVIDENCE");
  assert.equal(progress.retry.allowed, false);
  assert.match(progress.retry.reason, /ngân sách tìm kiếm/);
});
