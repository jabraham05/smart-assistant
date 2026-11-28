import type { Config } from "../config.js";
import * as db from "../db.js";
import { ollamaChat, parseJsonContent } from "../ollama.js";

// 2026-11-28, user feedback after live testing: the first two autonomous
// picks (synthetic biology, then neuromorphic computing chip specs) were
// "cool information" but not something the user could actually use or act
// on. The user's own framing: prioritize information that's useful and can
// help the user, branching out from there - not just anything novel/
// interesting in the focus area. Both prompts below now explicitly weight
// practical usefulness over trivia, ahead of (not instead of) novelty.
const USEFULNESS_INSTRUCTION =
  "Prioritize topics that would actually be useful to a real person - something that could help them " +
  "make a decision, solve a problem, learn a skill, choose a tool, or understand something they could " +
  "act on. Avoid topics that are only interesting trivia or abstract technical specs with no practical " +
  "use to someone who isn't a specialist in that exact field (e.g. a chip's power-consumption figures in " +
  "picojoules) - prefer the practical angle on a subject over the academic one.";

const FOLLOW_UP_SYSTEM_PROMPT = `You help an autonomous research assistant decide what to learn next.
Given a topic it just finished researching and the verified findings from that research, suggest 0-3
specific, concrete follow-up topics - natural next questions the findings themselves raise, not generic
restatements of the original topic. ${USEFULNESS_INSTRUCTION} If a focus area is given, only suggest
follow-ups that genuinely stay within or clearly relate to it - skip anything that would drift outside it,
even if the findings raise it. If nothing specific stands out, return an empty list. Respond with exactly
one JSON object: {"topics": string[]}.`;

// Autonomous learning mode's branching step (see docs/learning-mode.md):
// after a learning_mode-sourced queue item finishes, one Ollama call looks
// at what was actually found and proposes follow-ups - the genuinely new
// piece this mode adds on top of the pre-existing research_queue/drainQueue
// machinery. Every candidate still passes through enqueueTopic's existing
// dedup gate (research-queue.ts) - no second dedup mechanism here.
// `focus` is the user's optional steering (learning_mode_state.focus, e.g.
// "AI developments and technology") - keeps branching from drifting into
// unrelated territory just because a finding happened to mention it.
export async function proposeFollowUpTopics(
  config: Config,
  topic: string,
  findings: db.FindingDetail[],
  focus?: string,
): Promise<string[]> {
  const grounded = findings.filter((f) => f.confidence !== "unverified");
  if (grounded.length === 0) return [];

  const findingsText = grounded.map((f, i) => `${i + 1}. [${f.confidence}] ${f.claim}`).join("\n");
  const focusLine = focus ? `\n\nFocus area to stay within: ${focus}` : "";

  const { message } = await ollamaChat(config.ollamaHost, {
    model: config.researchModel,
    messages: [
      { role: "system", content: FOLLOW_UP_SYSTEM_PROMPT },
      { role: "user", content: `Topic researched: ${topic}\n\nFindings:\n${findingsText}${focusLine}` },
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

const SEED_SYSTEM_PROMPT_FOCUSED = `You help an autonomous research assistant pick its next topic to learn about when
it has nothing queued. The user has asked it to stay within this focus area: {{FOCUS}}. ${USEFULNESS_INSTRUCTION}
Given the user's current goals (if any) and a short list of things already researched recently, suggest exactly
one new, specific, concrete topic within or clearly related to the focus area - prefer one that connects to a
listed goal if a sensible connection exists, otherwise prefer the practical/applied angle on the focus area over
an academic one. Must be genuinely different from what's already listed, not a close variation, and NOT something
outside the focus area even if it seems interesting. Respond with exactly one JSON object: {"topic": string}.`;

const SEED_SYSTEM_PROMPT_UNFOCUSED = `You help an autonomous research assistant pick its next topic to learn about when
it has nothing queued. ${USEFULNESS_INSTRUCTION} Given the user's current goals (if any) and a short list of things
already researched recently, suggest exactly one new, specific, concrete topic worth learning about next - prefer
one that connects to a listed goal if a sensible connection exists. Must be genuinely different from what's already
listed, not a close variation. Respond with exactly one JSON object: {"topic": string}.`;

// Used only when the queue is empty at tick time (drainQueue's own
// branching only fires after a completed item, so an otherwise-idle queue
// would stall the mode entirely without this). Grounded on the user's
// active goals (event-bus's GET /goals?status=active - the closest
// existing signal for "what's actually useful to this specific person")
// and recent entities so it doesn't propose the same thing tick to tick.
// `focus` is the user's optional topical steering (learning_mode_state.focus).
export async function proposeSeedTopic(config: Config, focus?: string): Promise<string | undefined> {
  const recent = await db.listEntities(config, "project");
  const recentTitles = recent.slice(0, 10).map((e) => e.name);
  const recentText = recentTitles.length ? recentTitles.join("\n") : "(nothing researched yet)";

  let goalsText = "(none)";
  try {
    const res = await fetch(`${config.eventBusUrl}/goals?status=active`);
    if (res.ok) {
      const { goals } = (await res.json()) as { goals: { title: string }[] };
      if (goals.length) goalsText = goals.map((g) => g.title).join("\n");
    }
  } catch (e) {
    // Best-effort - a down event-bus shouldn't block seeding, just lose
    // this one grounding signal for this tick.
    console.error("proposeSeedTopic: failed to fetch active goals:", e);
  }

  const systemPrompt = focus
    ? SEED_SYSTEM_PROMPT_FOCUSED.replace("{{FOCUS}}", focus)
    : SEED_SYSTEM_PROMPT_UNFOCUSED;

  const { message } = await ollamaChat(config.ollamaHost, {
    model: config.researchModel,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: `User's current goals:\n${goalsText}\n\nAlready researched recently:\n${recentText}` },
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
