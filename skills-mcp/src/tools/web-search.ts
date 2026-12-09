import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { errorResult, textResult } from "../types.js";
import { resolveTopic } from "../lib/temporal-intent.js";

// Real, live-verified incident (2026-10-19, session amy-main): this tool had
// no cap at all - "each passage already fetched in full" per its own
// description below - and real calls returned 20-35KB tool results, which
// blew the model's own output token budget before any response was
// generated (pydantic_ai.exceptions.UnexpectedModelBehavior), then on retry
// overwrote a separate, perfectly good answer with a short, incomplete
// opener once a later attempt finally produced *some* text. This is the
// exact same bug class knowledge-lookup.ts's own _MAX_CONTENT_CHARS/
// truncate already fixed there (see that file's comment) - web_search just
// never got the same fix, and the model still reaches for it directly (by
// its literal name) often enough, despite knowledge_lookup being the
// intended live tool, that leaving it uncapped matters.
//
// Lowered 600 -> 300 (2026-12-02, session amy-main): see knowledge-lookup.ts's
// matching comment - a search-heavy turn made 6 tool calls in one turn and
// still overflowed num_ctx at the 600 cap, truncating the system prompt and
// producing a visibly incoherent reply. Kept as its own constant here
// rather than factored into a shared helper - low duplication risk for two
// call sites, not worth the indirection.
const _MAX_CONTENT_CHARS = 300;

export function truncate(text: string): string {
  return text.length > _MAX_CONTENT_CHARS ? `${text.slice(0, _MAX_CONTENT_CHARS)}…` : text;
}

interface RankedPassage {
  text: string;
  url: string;
  title: string;
  score: number;
  publishedDate?: string;
}

export function registerWebSearch(server: McpServer, config: Config): void {
  server.registerTool(
    "web_search",
    {
      title: "Search the web (legacy - prefer knowledge_lookup)",
      description:
        "Legacy tool, kept only for backward compatibility - use knowledge_lookup instead for this, every " +
        "time it's available. knowledge_lookup does everything this tool does (a live web search) PLUS " +
        "your saved knowledge/past research AND proper source citations, in one call. Only reach for this " +
        "one if knowledge_lookup is genuinely not bound this turn. Search the live web for a query and " +
        "return only the passages that actually address it - each " +
        "one already fetched in full and ranked against your query, not a raw search-result snippet. Use " +
        "this for anything that needs current, real-world information that could have changed or that you " +
        "don't already know for certain — news and current events, today's headlines, recent releases, " +
        "prices, scores, or any specific fact worth checking against a live source rather than guessing. " +
        "Do NOT use this for things fully answerable from general knowledge or casual conversation, or for " +
        "anything a more specific tool already covers (weather_get for weather, calendar_event for the " +
        "user's own calendar). If no passage actually answers the question, this returns noMatch:true - " +
        "say so directly rather than guessing or filling the gap with a plausible-sounding answer. If that " +
        "happens, try again with a more targeted or differently-worded query (a different phrasing, a " +
        "specific model/product/year, a site- or forum-specific angle) before concluding nothing exists. " +
        "Results may include a publishedDate - that's when the source page was published, not necessarily " +
        "when the event/fact it describes happened (an article can be published before an event it " +
        "previews, or long after one it recaps). If results disagree, don't just trust the most " +
        "detailed-sounding one - check whether each actually describes something that has already " +
        "occurred as of today, and prefer the one correctly reflecting the current/most recent state.",
      inputSchema: {
        query: z.string().describe("The search query, as specific as possible."),
        topic: z
          .enum(["general", "news"])
          .optional()
          .describe(
            "'news' biases results toward recent news articles (last few days); defaults to 'general'.",
          ),
        maxResults: z
          // coerce, not number(): the model sometimes sends a stringified
          // number ("5" instead of 5) for this exact field - observed live,
          // a real production failure (MCP error -32602 rejecting the whole
          // call outright). coerce runs it through Number() first, so a
          // stringified number still validates while genuine garbage fails.
          .coerce.number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe("How many source pages to search across, 1-10. Defaults to 5."),
      },
    },
    async ({ query, topic, maxResults }) => {
      if (!config.tavilyApiKey) {
        return errorResult("Web search is not configured (TAVILY_API_KEY not set).");
      }
      try {
        // Fix #3: don't trust the model's own topic choice for recency -
        // a relative query ("latest", "most recent", "current") with no
        // explicit date gets forced to "news" regardless of what was
        // passed, since that's the only way to get both recency-biased
        // results and a publishedDate (Fix #1) back from Tavily at all.
        // An explicit date reference always preserves the caller's choice.
        const resolvedTopic = resolveTopic(query, topic);
        const res = await fetch(`${config.knowledgeEngineUrl}/web-search`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, topic: resolvedTopic, maxSources: maxResults }),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          return errorResult(`web_search failed: ${res.status} ${body}`.trim());
        }
        const data = (await res.json()) as { passages: RankedPassage[]; noMatch: boolean };
        if (data.noMatch) {
          return textResult({
            query,
            noMatch: true,
            message: "No fetched passage actually answered this query - don't guess or fill the gap.",
          });
        }
        return textResult({
          query,
          results: data.passages.map((p) => ({
            title: p.title,
            url: p.url,
            content: truncate(p.text),
            publishedDate: p.publishedDate,
          })),
        });
      } catch (e) {
        return errorResult(`web_search failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  );
}
