import type { Config } from "../config.js";
import * as db from "../db.js";
import { ollamaChat, parseJsonContent } from "../ollama.js";
import { search } from "./search.js";
import { decideRoute } from "./router.js";

// Real gap found via live testing (2026-11-28): checkKnowledge's global
// minKeywordOverlap (config.minKeywordOverlap, default 1 - tuned for the
// live knowledge_lookup chat tool's natural-language questions) is far too
// permissive for the long, generic, many-clause sentences a topic
// generator produces ("Prompt Engineering Techniques to Improve Code
// Generation Accuracy...", "Practical Migration Paths from Cloud-Native
// Microservices..."). Four completely unrelated candidate topics (a
// Porsche oil change, cloud migration, LLM legal hallucinations, exam
// prep) all scored the identical 0.0164 and all passed the overlap-1 gate
// purely on sharing one generic word somewhere in a 400+ chunk corpus -
// 100% false-positive rate, not a goal-specific quirk. Rather than
// loosening/raising the global config (used by the live chat tool and
// research_queue's own dedup, too much blast radius to retune blind right
// now), this does its own stricter local check: same search()+decideRoute()
// pipeline, but a much higher keyword-overlap bar that only this
// seed-topic verification uses.
const SEED_TOPIC_MIN_KEYWORD_OVERLAP = 3;

// Exported for drainQueue's own "already known" fast-path (research-queue.ts)
// to reuse for learning_mode items specifically - the same false-positive
// shape showed up there too: a freshly-verified-novel seeded topic still
// got skipped as "already known" because that check used checkKnowledge's
// permissive global overlap, not this stricter one.
export async function isGenuinelyAlreadyKnown(config: Config, topic: string): Promise<boolean> {
  const results = await search(config, { query: topic, topK: 5 });
  const route = decideRoute(results[0], config.routeToWebThreshold, SEED_TOPIC_MIN_KEYWORD_OVERLAP);
  return route.source === "knowledge";
}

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

// User-requested (2026-11-28): "the goal here is to learn and become a
// master or expert in that topic" - before this, branching always reached
// outward for new adjacent subject matter, which surveys a neighborhood
// rather than building expertise in one thing. Depth now comes before
// breadth: given the mastery document's current coverage, prefer a
// follow-up that deepens or fills a real gap in what's already there
// over a brand-new tangential subject, even if the tangent is reachable
// from the findings.
const DEPTH_PRIORITY_INSTRUCTION =
  "You are shown the current state of the mastery document for this focus area, if one exists. Prefer " +
  "proposing a follow-up that deepens, extends, or fills a genuine gap in a section that's already there " +
  "(the next level of detail, a related sub-question the document doesn't yet answer, a practical angle " +
  "it's missing) over a brand-new topic that would start an unrelated section - the goal is depth and " +
  "genuine expertise in this one subject, not breadth across many loosely related ones. Only propose " +
  "something outside the document's current coverage if there's a clearly important gap a real expert in " +
  "this subject would be expected to know, not just because it's interesting or reachable from the findings.";

const FOLLOW_UP_SYSTEM_PROMPT = `You help an autonomous research assistant decide what to learn next.
Given a topic it just finished researching and the verified findings from that research, suggest 0-3
specific, concrete follow-up topics - natural next questions the findings themselves raise, not generic
restatements of the original topic. ${USEFULNESS_INSTRUCTION} ${DEPTH_PRIORITY_INSTRUCTION} If a focus area
is given, only suggest follow-ups that genuinely stay within or clearly relate to it - skip anything that
would drift outside it, even if the findings raise it. You are also told what's already queued/in-progress
and what's already been completed for this focus area - do NOT propose anything that duplicates or closely
overlaps either list, even if worded differently; the point is to cover genuinely new ground, not re-ask
something already covered or already coming up. If nothing specific stands out, return an empty list.
Respond with exactly one JSON object: {"topics": string[]}.`;

// Autonomous learning mode's branching step (see docs/learning-mode.md):
// after a learning_mode-sourced queue item finishes, one Ollama call looks
// at what was actually found and proposes follow-ups - the genuinely new
// piece this mode adds on top of the pre-existing research_queue/drainQueue
// machinery. Every candidate still passes through enqueueTopic's existing
// dedup gate (research-queue.ts) - no second dedup mechanism here.
// `focus` is the user's optional steering (learning_mode_state.focus, e.g.
// "AI developments and technology") - keeps branching from drifting into
// unrelated territory just because a finding happened to mention it.
// `queueContext` (pending/done topics for this focus, from
// listResearchQueueByDomain) is what makes this "decide where to go next"
// aware of the whole plan rather than reacting to one topic in isolation -
// real gap found via user feedback: without it, a branch could propose
// something that overlaps a still-pending planned subtopic, just worded
// differently enough to slip past the exact/lexeme-overlap dedup check.
export async function proposeFollowUpTopics(
  config: Config,
  topic: string,
  findings: db.FindingDetail[],
  focus?: string,
  queueContext?: { pending: string[]; done: string[] },
  masteryMarkdown?: string | null,
): Promise<string[]> {
  const grounded = findings.filter((f) => f.confidence !== "unverified");
  if (grounded.length === 0) return [];

  const findingsText = grounded.map((f, i) => `${i + 1}. [${f.confidence}] ${f.claim}`).join("\n");
  const focusLine = focus ? `\n\nFocus area to stay within: ${focus}` : "";
  const queueLine = queueContext
    ? `\n\nAlready queued/in-progress for this focus (don't duplicate): ${queueContext.pending.join("; ") || "(none)"}` +
      `\nAlready completed for this focus (don't duplicate): ${queueContext.done.join("; ") || "(none)"}`
    : "";
  const masteryLine = masteryMarkdown
    ? `\n\nCurrent mastery document for this focus area:\n${masteryMarkdown.slice(0, 4000)}`
    : "";

  const { message } = await ollamaChat(config.ollamaHost, {
    model: config.researchModel,
    messages: [
      { role: "system", content: FOLLOW_UP_SYSTEM_PROMPT },
      {
        role: "user",
        content: `Topic researched: ${topic}\n\nFindings:\n${findingsText}${focusLine}${queueLine}${masteryLine}`,
      },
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
${DEPTH_PRIORITY_INSTRUCTION} Given the user's current goals (if any), the current mastery document for this
focus area (if any), and a short list of things already researched recently, suggest exactly one new, specific,
concrete topic within or clearly related to the focus area - prefer one that deepens/fills a gap in the
existing mastery document, then one that connects to a listed goal, otherwise prefer the practical/applied
angle on the focus area over an academic one. Must be genuinely different from what's already listed, not a
close variation, and NOT something outside the focus area even if it seems interesting. Respond with exactly
one JSON object: {"topic": string}.`;

const SEED_SYSTEM_PROMPT_UNFOCUSED = `You help an autonomous research assistant pick its next topic to learn about when
it has nothing queued. ${USEFULNESS_INSTRUCTION} Given the user's current goals (if any) and a short list of things
already researched recently, suggest exactly one new, specific, concrete topic worth learning about next - prefer
one that connects to a listed goal if a sensible connection exists. Must be genuinely different from what's already
listed, not a close variation. Respond with exactly one JSON object: {"topic": string}.`;

// Real gap found via live testing (2026-11-28): with an exam-prep goal
// active, every single attempt independently re-derived "how to study for
// the exam" from the goal and got rejected by checkKnowledge as already
// covered (a real document already existed from an earlier research run
// on that exact goal) - the model has no memory of its own prior attempt
// within a single call, so it kept circling back to the same obvious
// angle instead of trying something genuinely different. Each tick before
// this fix wasted a full tick cycle finding that out one topic at a time.
const MAX_SEED_ATTEMPTS = 4;

// Used only when the queue is empty at tick time (drainQueue's own
// branching only fires after a completed item, so an otherwise-idle queue
// would stall the mode entirely without this). Grounded on the user's
// active goals (event-bus's GET /goals?status=active - the closest
// existing signal for "what's actually useful to this specific person")
// and recent entities so it doesn't propose the same thing tick to tick.
// `focus` is the user's optional topical steering (learning_mode_state.focus).
// Verifies novelty itself (checkKnowledge) before returning, retrying with
// the rejected attempts fed back as "don't suggest these again" context -
// so one call either returns something genuinely new or gives up, rather
// than handing back something the caller's own enqueueTopic will just
// reject anyway, one tick at a time.
export async function proposeSeedTopic(config: Config, focus?: string): Promise<string | undefined> {
  const recent = await db.listEntities(config, "project");
  // Merged with the domain-scoped research_queue "done" list (not just
  // entities, which only exist for consolidated projects and can lag) -
  // this is only ever called with an empty queue, so there's no "pending"
  // list to worry about here, just making sure it doesn't re-propose
  // something already completed for this exact focus area.
  const { done: domainDone } = await db.listResearchQueueByDomain(config, focus ?? null);
  const recentTitles = Array.from(new Set([...recent.slice(0, 10).map((e) => e.name), ...domainDone]));

  // Depth-first continuation: once the planned curriculum is exhausted,
  // the "what's next" fallback should still prefer deepening the existing
  // mastery document over inventing a new tangent - see
  // DEPTH_PRIORITY_INSTRUCTION.
  const masteryDoc = focus ? await db.findMasteryDocument(config, focus) : undefined;
  const masterySection = masteryDoc?.markdown
    ? `\n\nCurrent mastery document for this focus area:\n${masteryDoc.markdown.slice(0, 4000)}`
    : "";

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

  const rejected: string[] = [];
  for (let attempt = 0; attempt < MAX_SEED_ATTEMPTS; attempt++) {
    const alreadyListed = [...recentTitles, ...rejected];
    const recentText = alreadyListed.length ? alreadyListed.join("\n") : "(nothing researched yet)";
    const rejectedNote = rejected.length
      ? `\n\nAlready tried and found to be already-covered this round, do NOT repeat or closely vary these: ${rejected.join("; ")}`
      : "";
    // Real gap found via live testing: feeding back rejected *phrasings*
    // alone wasn't enough - every retry kept re-deriving the same angle on
    // the same goal (closely-worded variations of "how to study for the
    // exam" all collide with one already-researched document). After 2
    // rejections, drop the goal-connection framing entirely rather than
    // trusting the model to notice it should pivot on its own.
    const goalsSection =
      attempt < 2
        ? `User's current goals:\n${goalsText}`
        : "Ignore the user's goals entirely for this attempt - every goal-connected angle tried so far was " +
          "already covered. Pick something useful and within the focus area that has nothing to do with " +
          "any of their current goals.";

    const { message } = await ollamaChat(config.ollamaHost, {
      model: config.researchModel,
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: `${goalsSection}\n\nAlready researched recently:\n${recentText}${rejectedNote}${masterySection}`,
        },
      ],
      format: {
        type: "object",
        properties: { topic: { type: "string" } },
        required: ["topic"],
      },
    });

    const parsed = parseJsonContent<{ topic: unknown }>(message.content, { topic: "" });
    const topic = typeof parsed.topic === "string" ? parsed.topic.trim() : "";
    if (!topic) continue;

    if (!(await isGenuinelyAlreadyKnown(config, topic))) return topic;
    rejected.push(topic);
  }

  // Every attempt this round turned out already-covered - genuinely
  // nothing new to seed right now, not a failure; the next tick tries
  // again fresh (a different random model sample, possibly new goals).
  return undefined;
}

const PLAN_SYSTEM_PROMPT = `You help an autonomous research assistant build a learning plan for a broad subject,
instead of picking one random topic at a time. Given a subject area, break it down into 5-8 concrete,
specific subtopics that together build a solid working understanding of it - ordered so fundamentals and
foundational concepts come before more advanced or niche ones. ${USEFULNESS_INSTRUCTION} Each subtopic should
be something a person could actually research and learn as its own topic, not a vague restatement of the
overall subject. Respond with exactly one JSON object: {"subtopics": string[]}.`;

// User-requested (2026-11-28): "shouldn't she prioritize... create a plan
// and then keep exploring... it should plan out what is needed to learn,
// then explore those topics." Before this, every topic (seeded or
// branched) was decided one at a time with no notion of an overall
// curriculum. Called once per focus area (see learning_mode_state.
// plan_focus) rather than once per tick - a broad subject like "robotics"
// gets broken into a concrete, ordered list of subtopics up front; each
// one still goes through enqueueTopic's normal dedup once the caller
// enqueues it, and proposeFollowUpTopics/proposeSeedTopic still handle
// what happens once the planned subtopics are exhausted (adaptive
// continuation, not a second planning mechanism).
export async function planCurriculum(config: Config, focus: string): Promise<string[]> {
  const { message } = await ollamaChat(config.ollamaHost, {
    model: config.researchModel,
    messages: [
      { role: "system", content: PLAN_SYSTEM_PROMPT },
      { role: "user", content: `Subject: ${focus}` },
    ],
    format: {
      type: "object",
      properties: { subtopics: { type: "array", items: { type: "string" } } },
      required: ["subtopics"],
    },
  });

  const parsed = parseJsonContent<{ subtopics: unknown }>(message.content, { subtopics: [] });
  if (!Array.isArray(parsed.subtopics)) return [];
  return parsed.subtopics.filter((t): t is string => typeof t === "string" && t.trim().length > 0).slice(0, 8);
}
