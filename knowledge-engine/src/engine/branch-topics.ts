import type { Config } from "../config.js";
import * as db from "../db.js";
import { ollamaChat, parseJsonContent } from "../ollama.js";

const FOLLOW_UP_SYSTEM_PROMPT = `You help an autonomous research assistant decide what to learn next.
Given a topic it just finished researching and the verified findings from that research, suggest 0-3
specific, concrete follow-up topics - natural next questions the findings themselves raise, not generic
restatements of the original topic. If nothing specific stands out, return an empty list.
Respond with exactly one JSON object: {"topics": string[]}.`;

// Autonomous learning mode's branching step (see docs/learning-mode.md):
// after a learning_mode-sourced queue item finishes, one Ollama call looks
// at what was actually found and proposes follow-ups - the genuinely new
// piece this mode adds on top of the pre-existing research_queue/drainQueue
// machinery. Every candidate still passes through enqueueTopic's existing
// dedup gate (research-queue.ts) - no second dedup mechanism here.
export async function proposeFollowUpTopics(
  config: Config,
  topic: string,
  findings: db.FindingDetail[],
): Promise<string[]> {
  const grounded = findings.filter((f) => f.confidence !== "unverified");
  if (grounded.length === 0) return [];

  const findingsText = grounded.map((f, i) => `${i + 1}. [${f.confidence}] ${f.claim}`).join("\n");

  const { message } = await ollamaChat(config.ollamaHost, {
    model: config.researchModel,
    messages: [
      { role: "system", content: FOLLOW_UP_SYSTEM_PROMPT },
      { role: "user", content: `Topic researched: ${topic}\n\nFindings:\n${findingsText}` },
    ],
    format: {
      type: "object",
      properties: { topics: { type: "array", items: { type: "string" } } },
      required: ["topics"],
    },
  });

  const parsed = parseJsonContent<{ topics: unknown }>(message.content, { topics: [] });
  if (!Array.isArray(parsed.topics)) return [];
  return parsed.topics.filter((t): t is string => typeof t === "string" && t.trim().length > 0).slice(0, 3);
}

const SEED_SYSTEM_PROMPT = `You help an autonomous research assistant pick its next topic to learn about when
it has nothing queued. Given a short list of things it has already researched recently, suggest exactly one
new, specific, concrete topic worth learning about next - something genuinely different from what's already
listed, not a close variation. Respond with exactly one JSON object: {"topic": string}.`;

// Used only when the queue is empty at tick time (drainQueue's own
// branching only fires after a completed item, so an otherwise-idle queue
// would stall the mode entirely without this). Lightly grounded on recent
// entities so it doesn't propose the same thing tick to tick.
export async function proposeSeedTopic(config: Config): Promise<string | undefined> {
  const recent = await db.listEntities(config, "project");
  const recentTitles = recent.slice(0, 10).map((e) => e.name);
  const recentText = recentTitles.length ? recentTitles.join("\n") : "(nothing researched yet)";

  const { message } = await ollamaChat(config.ollamaHost, {
    model: config.researchModel,
    messages: [
      { role: "system", content: SEED_SYSTEM_PROMPT },
      { role: "user", content: `Already researched recently:\n${recentText}` },
    ],
    format: {
      type: "object",
      properties: { topic: { type: "string" } },
      required: ["topic"],
    },
  });

  const parsed = parseJsonContent<{ topic: unknown }>(message.content, { topic: "" });
  const topic = typeof parsed.topic === "string" ? parsed.topic.trim() : "";
  return topic.length > 0 ? topic : undefined;
}
