const dns = require("node:dns/promises");

const topic = "Simple harmonic motion";
const sources = [
  ["restoring", "How does restoring force depend on displacement?",
    "In simple harmonic motion, restoring force is proportional to displacement and points toward equilibrium in an ideal spring."],
  ["period", "Which parameters determine the period?",
    "The period of simple harmonic motion depends on mass and spring stiffness, with greater stiffness reducing the period for the same mass."],
  ["damping", "How does damping affect the amplitude?",
    "With weak damping, the amplitude of simple harmonic motion decreases exponentially as the system loses energy to its surroundings."],
  ["resonance", "When does resonance amplify the response?",
    "In simple harmonic motion, resonance amplifies the response when the forcing frequency approaches the natural frequency of the system."],
].map(([term, question, quote]) => ({
  term, question, quote, url: `https://physics-fixture.edu/${term}`,
}));

function geminiAnswer(input) {
  if (Array.isArray(input.questions)) {
    const evidence = [];
    for (const question of input.questions) {
      const source = sources.find((item) => item.question === question.question);
      const chunk = source && question.chunks.find((item) => item.content.includes(source.quote));
      if (chunk) evidence.push({
        questionId: question.id, chunkId: chunk.chunkId, sourceVersionId: chunk.sourceVersionId,
        originalQuote: source.quote, evidenceText: source.quote, reason: "Exact fixture passage",
      });
    }
    return { evidence };
  }
  if (Array.isArray(input.claims)) return {
    verdicts: input.claims.map((claim) => ({
      claimId: claim.claimId, status: claim.quote.includes(claim.claim) ? "verified" : "unsupported",
    })),
  };
  if (Array.isArray(input.evidence)) return {
    claims: input.evidence.map(({ evidenceId, quote }) => ({ evidenceId, text: quote })),
  };
  if (input.question) {
    if (!input.context?.length) return { related: true, content: sources[0].quote };
    const context = input.context[0];
    const quote = context.content.slice(0, 280);
    return { related: true, claims: [{ text: quote, citations: [{
      contextId: context.contextId, referenceId: context.referenceId,
      documentId: context.documentId || null, sourceId: context.sourceId || null,
      page: context.page || null, quote,
    }] }] };
  }
  if (input.topic === topic) return {
    researchQuestions: sources.map(({ question }) => question),
    searchQueries: sources.map(({ term }) => `${topic} ${term}`),
  };
  throw Error("Unexpected Gemini fixture payload");
}

// Chỉ fixture thay transport; ứng dụng vẫn chạy kiểm tra ngân sách, nguồn và trích dẫn thật.
function installEngineProviders() {
  dns.lookup = async (host) => {
    if (host !== "physics-fixture.edu") throw Error("Unexpected provider fixture hostname");
    return [{ address: "93.184.216.34", family: 4 }];
  };
  global.fetch = async (target, options) => {
    const url = new URL(target);
    if (url.origin === "https://api.tavily.com" && url.pathname === "/search") {
      const { query } = JSON.parse(options.body);
      return Response.json({ results: sources.filter(({ term }) => query.toLowerCase().includes(term))
        .map(({ url, term, quote }) => ({ url, title: `${topic} ${term}`, content: quote })) });
    }
    if (url.hostname === "generativelanguage.googleapis.com") {
      const { messages } = JSON.parse(options.body);
      const input = JSON.parse(messages.find(({ role }) => role === "user").content);
      return Response.json({ choices: [{ message: { content: JSON.stringify(geminiAnswer(input)) } }] });
    }
    const source = sources.find((item) => item.url === url.href);
    if (!source) throw Error("Unexpected provider fixture URL");
    return new Response(`<article><p>${source.quote}</p></article>`, {
      headers: { "Content-Type": "text/html" },
    });
  };
}

module.exports = { installEngineProviders, topic };
