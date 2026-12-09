import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { knowledgeSearch } from "../lib/knowledge-engine-client.js";
import { errorResult, textResult } from "../types.js";
import { resolveTopic } from "../lib/temporal-intent.js";

// Real, live-verified incident: combining topK=3 saved-knowledge chunks with
// maxWebSources=3 (up to 5 passages) and returning each one's full,
// untruncated content produced a 34KB tool result in one real test, which
// then blew the model's own output token budget before any response was
// generated at all (pydantic_ai.exceptions.UnexpectedModelBehavior) - and a
// retry that piled on a second raw ~41KB web_search result on top of that
// produced a bizarre, off-topic "Search Refinement Plan" reply instead of an
// answer. Capping each item's content here, not raising maxWebSources/topK's
// own caps - those already bound how many results come back; this bounds
// how much raw text each one is allowed to carry into the model's context.
//
// Lowered 600 -> 300 (2026-12-02, session amy-main): a genuinely
// search-heavy question ("full Marvel/Fox movie list before Avengers:
// Doomsday") made 6 search-tool calls in one turn, each still up to ~6.7KB
// even at the 600 cap (up to 8 items/call between saved-knowledge + web
// passages), pushing the final request to 21,228 input tokens against a
// 16,384 num_ctx - Ollama silently truncated from the oldest end (almost
// certainly the system prompt), and the model lost its own formatting/
// coherence instructions mid-generation, visibly "thinking out loud" in
// the shipped reply ("...Avengers! Wait no I..."). 300 isn't enough for
// every nuance but is enough for the fact/date this tool exists to
// surface; paired with the num_ctx bump (see docker-compose.yml's
// OLLAMA_CONTEXT_LENGTH) rather than relied on alone.
const _MAX_CONTENT_CHARS = 300;

function truncate(text: string): string {
  return text.length > _MAX_CONTENT_CHARS ? `${text.slice(0, _MAX_CONTENT_CHARS)}…` : text;
}

interface WebPassage {
  text: string;
  url: string;
  title: string;
  score: number;
  publishedDate?: string;
}

/** One factual lookup across saved world knowledge and the live web. */
export function registerKnowledgeLookup(server: McpServer, config: Config): void {
  server.registerTool(
    "knowledge_lookup",
    {
      title: "Look up information",
      description:
        "Search Amy's saved documents and past research AND the live web together for an immediate " +
        "factual answer. Results are labeled by source and include citations. Use this for facts, " +
        "reference material, current information, or when unsure. This is a lookup only; it does not " +
        "start or save a research task. Growth decides what deserves ongoing research, and the Research " +
        "agent creates or updates the saved knowledge document. For facts about what the user told Amy, " +
        "use memory_recall. If neither source supports an answer, say you could not verify it. " +
        // Real, live-verified incident (2026-12-08, session amy-main): asked
        // for the most recent Super Bowl winner, the model received both a
        // correct Super Bowl LX passage and an outdated Super Bowl LIX one
        // in the SAME response, and picked the outdated one - a detailed
        // Wikipedia page read as more authoritative than a correct but
        // terse one-line mention. publishedDate (when present) is the
        // actual date of the SOURCE PAGE, not necessarily the event or fact
        // it describes - a January 2026 article can describe a February
        // 2026 event that hasn't happened yet, or recap one from years
        // earlier. Use it as one signal among several, never the sole
        // basis for picking a "most recent" answer.
        "Web results may include a publishedDate - that's when the source page was published, not " +
        "necessarily when the event/fact it describes happened. If web results disagree, don't just " +
        "trust the most detailed-sounding one: check whether each result's content actually describes " +
        "something that has already occurred as of today, and prefer the one that correctly reflects " +
        "the current/most recent state - if that's genuinely unclear from what's available, say so " +
        "rather than picking confidently.",
      inputSchema: {
        query: z.string().min(1, "query must not be empty").describe("What to look up."),
        domain: z.string().optional().describe("Optional topic area, such as automotive or Warframe."),
        topK: z.coerce.number().int().min(1).max(5).optional().describe("Saved-knowledge results, 1-5; defaults to 3."),
        maxWebSources: z.coerce.number().int().min(1).max(5).optional().describe("Web sources to inspect, 1-5; defaults to 3."),
      },
    },
    async ({ query, domain, topK, maxWebSources }) => {
      const [knowledge, web] = await Promise.allSettled([
        knowledgeSearch(config, query, { domain, topK: topK ?? 3 }),
        (async () => {
          if (!config.tavilyApiKey) throw new Error("Web search is not configured (TAVILY_API_KEY not set).");
          // Fix #3: this tool has no model-facing topic param at all, so
          // resolve it entirely server-side - a relative query ("latest",
          // "most recent", "current") with no explicit date gets "news"
          // (the only way Tavily returns a publishedDate, see Fix #1),
          // an explicit date reference stays on the default "general".
          const resolvedTopic = resolveTopic(query, undefined);
          const response = await fetch(`${config.knowledgeEngineUrl}/web-search`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ query, topic: resolvedTopic, maxSources: maxWebSources ?? 3, maxPassages: 5 }),
            signal: AbortSignal.timeout(35_000),
          });
          if (!response.ok) {
            const body = await response.text().catch(() => "");
            throw new Error(`Web search failed: ${response.status} ${body}`.trim());
          }
          return (await response.json()) as { passages: WebPassage[]; noMatch: boolean };
        })(),
      ]);

      const results: Record<string, unknown> = { query };
      if (knowledge.status === "fulfilled") {
        results.savedKnowledge = knowledge.value.map((k) => ({ ...k, content: truncate(k.content) }));
      } else results.savedKnowledgeError = knowledge.reason instanceof Error ? knowledge.reason.message : String(knowledge.reason);
      if (web.status === "fulfilled") {
        results.web = web.value.noMatch
          ? { noMatch: true, results: [] }
          : {
              noMatch: false,
              results: web.value.passages.map((p) => ({
                title: p.title,
                url: p.url,
                content: truncate(p.text),
                publishedDate: p.publishedDate,
              })),
            };
      } else results.webError = web.reason instanceof Error ? web.reason.message : String(web.reason);

      if (knowledge.status === "rejected" && web.status === "rejected") {
        return errorResult(`knowledge_lookup failed: ${JSON.stringify(results)}`);
      }
      return textResult(results);
    },
  );
}
