#!/usr/bin/env node
// Step 1 of the search-pipeline rework: look at RAW Tavily output only -
// no ranking, no truncation, no model involved - to confirm what "get
// results" actually gives us before building rank/context/consolidate on
// top of it. See docs/search-pipeline-rework.md (if/when written) for the
// full pipeline decision.
//
// Usage:
//   TAVILY_API_KEY=... node scripts/test-tavily-search.mjs
//   node scripts/test-tavily-search.mjs --query="custom query here"

const apiKey = process.env.TAVILY_API_KEY;
if (!apiKey) {
  console.error("Set TAVILY_API_KEY in the environment");
  process.exit(1);
}

const customQuery = process.argv.find((a) => a.startsWith("--query="))?.slice("--query=".length);

// A small, deliberately varied set - the kind of questions Amy actually
// gets, not just the one that broke (2026-12-02's Marvel movie list):
// a broad enumeration (many discrete facts), a narrow current-event fact
// (one right answer), and a how-to/explainer (needs synthesis, not a list).
const QUERIES = customQuery
  ? [{ label: "custom", query: customQuery, topic: "general" }]
  : [
      { label: "broad-enumeration", query: "complete list of Marvel Cinematic Universe movies with release dates 2024 2025 2026", topic: "general" },
      { label: "narrow-current-event", query: "Avengers Doomsday official release date", topic: "news" },
      { label: "how-to-explainer", query: "how does Ollama flash attention reduce VRAM usage", topic: "general" },
    ];

async function tavilySearch(query, topic) {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query, topic, max_results: 5 }),
  });
  if (!res.ok) {
    throw new Error(`Tavily search failed: ${res.status} ${await res.text().catch(() => "")}`);
  }
  return res.json();
}

function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "?";
  }
}

for (const { label, query, topic } of QUERIES) {
  console.log(`\n${"=".repeat(80)}\n[${label}] query="${query}" topic=${topic}\n${"=".repeat(80)}`);
  const data = await tavilySearch(query, topic);
  console.log(`response_time=${data.response_time}s results=${data.results.length}`);
  data.results.forEach((r, i) => {
    console.log(
      `\n  #${i + 1} score=${r.score.toFixed(3)} domain=${domainOf(r.url)} chars=${r.content.length}\n` +
        `  title: ${r.title}\n` +
        `  url: ${r.url}\n` +
        `  content: ${r.content.slice(0, 400).replace(/\n/g, " ")}${r.content.length > 400 ? "…" : ""}`,
    );
  });
}
