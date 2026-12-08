#!/usr/bin/env node
// Diagnostic harness for the search-intake stage (get results -> chunk ->
// rank), run against knowledge-engine's real /web-search endpoint - no
// mocking, no raw-Tavily shortcut. Built while reworking the search
// pipeline (session amy-main, 2026-12-02): surfaces domain diversity
// (a single source chunked many times looks like "many results" but
// isn't independent agreement) and chunk-size outliers (the bug this
// session's chunk-text.ts fix targeted) across a deliberately varied
// query set, not just the one query that originally broke.
//
// Must run with network access to knowledge-engine (inside the docker
// network) - from the host:
//   docker cp scripts/test-search-intake-pipeline.mjs assistant-knowledge-engine-1:/tmp/test.mjs
//   docker compose exec -T knowledge-engine node /tmp/test.mjs
// Or set KNOWLEDGE_ENGINE_URL if running somewhere already on that network.

const KNOWLEDGE_ENGINE_URL = process.env.KNOWLEDGE_ENGINE_URL || "http://localhost:3005";

const QUERIES = [
  { label: "broad-enumeration", query: "complete list of Marvel and Fox movies to watch before Avengers Doomsday with release dates", topic: "general" },
  { label: "narrow-current-event", query: "Avengers Doomsday official release date", topic: "news" },
  { label: "how-to-explainer", query: "how does Ollama flash attention reduce VRAM usage", topic: "general" },
  { label: "single-canonical-source", query: "Ollama OLLAMA_CONTEXT_LENGTH environment variable default value documentation", topic: "general" },
  { label: "contested-subjective", query: "is Avengers Doomsday going to be good reviews early reactions", topic: "news" },
  { label: "very-specific-fact", query: "what GPU does RTX 5070 have how much VRAM", topic: "general" },
  { label: "ambiguous-short-query", query: "doomsday movie", topic: "general" },
  { label: "recipe-howto", query: "how to make authentic carbonara pasta from scratch", topic: "general" },
  { label: "troubleshooting-error", query: "nginx 502 bad gateway behind docker compose reverse proxy fix", topic: "general" },
  { label: "product-comparison", query: "RTX 5070 vs RTX 5080 which is better for gaming", topic: "general" },
  { label: "definition-explain", query: "what is retrieval augmented generation RAG", topic: "general" },
  { label: "hyperlocal-timesensitive", query: "Bothell Washington weather forecast this week", topic: "news" },
  { label: "multi-entity-fact", query: "who directed Avengers Doomsday and who wrote the screenplay", topic: "general" },
  { label: "false-premise", query: "why did Apple discontinue the iPhone lineup in 2024", topic: "general" },
  { label: "historical-fact", query: "when did World War 2 end", topic: "general" },
  { label: "scientific-fact", query: "what causes the aurora borealis", topic: "general" },
  { label: "price-lookup", query: "how much does a PS5 Pro cost right now", topic: "general" },
  { label: "sports-score", query: "who won the most recent Super Bowl", topic: "news" },
  { label: "health-medical", query: "is it safe to take ibuprofen and acetaminophen together", topic: "general" },
  { label: "software-version", query: "latest stable version of Node.js", topic: "general" },
  { label: "local-business", query: "best rated sushi restaurants in Bothell Washington", topic: "general" },
  { label: "obscure-niche", query: "FlashInfer vs vLLM PagedAttention performance difference", topic: "general" },
  { label: "multi-step-howto", query: "how to set up a reverse SSH tunnel through a NAT", topic: "general" },
  { label: "celebrity-bio", query: "how old is Robert Downey Jr", topic: "general" },
  { label: "acronym-expansion", query: "what does RAG stand for in AI", topic: "general" },
  { label: "comparison-abstract", query: "difference between REST and GraphQL", topic: "general" },
  { label: "future-dated-fact", query: "when is the next total solar eclipse visible from North America", topic: "general" },
];

function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "?";
  }
}

async function runQuery({ label, query, topic }) {
  const res = await fetch(`${KNOWLEDGE_ENGINE_URL}/web-search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, maxSources: 5, maxPassages: 8, topic }),
  });
  const data = await res.json();
  const passages = data.passages || [];
  const domains = passages.map((p) => domainOf(p.url));
  const uniqueDomains = [...new Set(domains)];
  const domainCounts = {};
  for (const d of domains) domainCounts[d] = (domainCounts[d] || 0) + 1;
  const maxDomainShare = passages.length ? Math.max(...Object.values(domainCounts)) / passages.length : 0;
  const chars = passages.map((p) => p.text.length);

  return {
    label,
    query,
    topic,
    noMatch: data.noMatch,
    passageCount: passages.length,
    uniqueDomainCount: uniqueDomains.length,
    // Share of the result set held by the single most-represented domain -
    // the real signal for "is this actually multiple sources, or one
    // source chunked many times."
    maxDomainSharePct: Math.round(maxDomainShare * 100),
    dominantDomain: Object.entries(domainCounts).sort((a, b) => b[1] - a[1])[0]?.[0],
    chunkCharsMin: chars.length ? Math.min(...chars) : null,
    chunkCharsMax: chars.length ? Math.max(...chars) : null,
    chunkCharsAvg: chars.length ? Math.round(chars.reduce((a, b) => a + b, 0) / chars.length) : null,
    passages: passages.map((p) => ({ domain: domainOf(p.url), score: p.score, chars: p.text.length })),
  };
}

const results = [];
for (const q of QUERIES) {
  console.log(`Running [${q.label}]...`);
  try {
    results.push(await runQuery(q));
  } catch (e) {
    results.push({ label: q.label, query: q.query, error: e.message });
  }
}

console.log(`\n${"=".repeat(100)}\nSUMMARY\n${"=".repeat(100)}`);
console.log(
  [
    "label".padEnd(24),
    "passages".padEnd(9),
    "domains".padEnd(8),
    "maxDomShare".padEnd(12),
    "dominant".padEnd(20),
    "charsMin-Max(avg)",
  ].join(" | "),
);
for (const r of results) {
  if (r.error) {
    console.log(`${r.label.padEnd(24)} | ERROR: ${r.error}`);
    continue;
  }
  console.log(
    [
      r.label.padEnd(24),
      String(r.passageCount).padEnd(9),
      String(r.uniqueDomainCount).padEnd(8),
      `${r.maxDomainSharePct}%`.padEnd(12),
      String(r.dominantDomain).padEnd(20),
      `${r.chunkCharsMin}-${r.chunkCharsMax} (${r.chunkCharsAvg})`,
    ].join(" | "),
  );
}

console.log(`\n${"=".repeat(100)}\nFull results (JSON)\n${"=".repeat(100)}`);
console.log(JSON.stringify(results, null, 2));
