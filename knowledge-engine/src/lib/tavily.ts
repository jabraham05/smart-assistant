// Duplicated from skills-mcp/src/lib/tavily.ts rather than shared via a
// package - matches this project's existing precedent of small per-service
// infra clients (coding-orchestrator/src/ollama.ts duplicates rather than
// shares its Ollama chat client too).
const TAVILY_API_URL = "https://api.tavily.com/search";

export interface TavilyResult {
  title: string;
  url: string;
  content: string;
  publishedDate?: string;
}

export interface TavilySearchOptions {
  topic?: "general" | "news";
  maxResults?: number;
}

const NEWS_DAYS = 3;

// Real, live-verified incident (2026-12-02, session amy-main): raw Tavily
// results for a real query mixed in a search engine's own results page
// (ecosia.org - not a source at all, just an index of other sources) and a
// self-contradictory content-farm listicle (powersof10.com, scored 0.669 -
// high enough to clear any plausible relevance floor despite listing wrong
// years for several movies) alongside genuinely good sources (Wikipedia,
// official sites). Confirmed via direct API test that Tavily's own
// exclude_domains parameter removes exactly this class of result with no
// loss to the good ones. This is a relevance-vs-reliability gap no ranking
// signal (Tavily's own score, or this project's own semantic/keyword
// rerank downstream) is positioned to catch on its own - a topically
// relevant page can still be a bad source. Meta-search/aggregator pages
// and low-content-density social posts are excluded outright here, not
// left to the ranker to maybe downweight.
const EXCLUDED_DOMAINS = [
  "ecosia.org",
  "bing.com",
  "duckduckgo.com",
  "facebook.com",
  "x.com",
  "twitter.com",
  "threads.com",
  "reddit.com",
  "quora.com",
  "pinterest.com",
];

export async function tavilySearch(
  apiKey: string,
  query: string,
  options: TavilySearchOptions = {},
): Promise<TavilyResult[]> {
  const res = await fetch(TAVILY_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      query,
      topic: options.topic ?? "general",
      max_results: options.maxResults ?? 5,
      exclude_domains: EXCLUDED_DOMAINS,
      ...(options.topic === "news" ? { days: NEWS_DAYS } : {}),
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Tavily search failed: ${res.status} ${body}`.trim());
  }

  const data = (await res.json()) as {
    results: Array<{ title: string; url: string; content: string; published_date?: string }>;
  };

  return data.results.map((r) => ({
    title: r.title,
    url: r.url,
    content: r.content,
    publishedDate: r.published_date || undefined,
  }));
}
