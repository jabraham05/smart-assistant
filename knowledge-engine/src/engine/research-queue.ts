import type { Config } from "../config.js";
import * as db from "../db.js";
import { checkKnowledge, runWebResearchAndPersist } from "./research.js";
import { prefetchResearchCandidates } from "./research-agent.js";
import type { CandidateBatch } from "./web-search.js";
import type { SearchResult } from "./search.js";
import { proposeFollowUpTopics, isGenuinelyAlreadyKnown } from "./branch-topics.js";
import { consolidateProject } from "./consolidate.js";
import { updateMasteryDocument } from "./mastery.js";
import { notifySession } from "../notify.js";

export interface EnqueueInput {
  topic: string;
  domain?: string;
  originSessionId?: string;
  triggerSource?: string;
  // Set only by learning mode's /learning-mode/seed-topic (see
  // docs/learning-mode.md) - proposeSeedTopic already verified novelty
  // itself via a much stricter local keyword-overlap bar
  // (isGenuinelyAlreadyKnown, overlap >= 3) than this function's own
  // already-known check uses (config.minKeywordOverlap, default 1 - tuned
  // for the live knowledge_lookup chat tool's short natural questions, not
  // a topic generator's long multi-clause sentences). Running the
  // permissive check again here would just re-reject what was already
  // confirmed novel. The exact-match/overlapping-pending checks above
  // still run regardless - a different concern (duplicate queue entries),
  // not the already-known routing decision.
  skipAlreadyKnownCheck?: boolean;
}

export interface EnqueueResult {
  queued: boolean;
  reason?: string;
  id?: number;
  // Set when `reason` is a duplicate/overlap match against an existing
  // queue entry - the id a caller that can't just drop the request (e.g.
  // an already-approved project) should adopt instead of failing. Real
  // bug found via live testing: approving a project whose title overlapped
  // an existing queue entry from an unrelated goal/project just 409'd with
  // no way forward and no visibility into the entry it collided with.
  existingQueueId?: number;
  // Set when `reason` is "already known" - nothing to enqueue because the
  // topic is already well covered; a caller like project approval can
  // consolidate directly from these results instead of failing.
  alreadyKnown?: boolean;
  knowledgeResults?: SearchResult[];
}

// The self-learning research queue's write path. Called from two places:
// chat-orchestrator, ambiently, whenever the Coordinator's classifier
// notices the user mentioning a topic Amy seems to know little about (see
// docs/chat-orchestrator.md's Coordinator section); and event-bus,
// deterministically, every time a new goal is created (see
// event-bus/src/index.ts's POST /goals) - a robust backstop independent of
// whether the classifier caught the moment. Dedup gate runs in cheapest-
// first order so a redundant enqueue never reaches the (comparatively
// expensive) knowledge-base check unnecessarily.
export async function enqueueTopic(config: Config, input: EnqueueInput): Promise<EnqueueResult> {
  const topic = input.topic.trim();
  if (!topic) return { queued: false, reason: "empty topic" };

  const exact = await db.findExactPendingTopic(config, topic);
  if (exact) return { queued: false, reason: `already queued as #${exact.id}`, existingQueueId: exact.id };

  const overlapping = await db.findOverlappingPendingTopic(config, topic, config.researchQueueDedupMinOverlap);
  if (overlapping) {
    return {
      queued: false,
      reason: `overlaps already-queued #${overlapping.id} ("${overlapping.topic}")`,
      existingQueueId: overlapping.id,
    };
  }

  // Reuses the exact same deterministic knowledge-vs-web routing decision
  // /research already makes (engine/research.ts's checkKnowledge) - if
  // it's already well covered, there's nothing to queue. This is also why
  // this check runs last: it's a real hybrid-search query, more expensive
  // than the two lexeme/exact checks above. Skipped when the caller
  // already verified novelty with a stricter bar (see EnqueueInput's
  // skipAlreadyKnownCheck comment).
  if (!input.skipAlreadyKnownCheck) {
    const { route, knowledgeResults } = await checkKnowledge(config, { query: topic, domain: input.domain });
    if (route.source === "knowledge") {
      return { queued: false, reason: `already known: ${route.reason}`, alreadyKnown: true, knowledgeResults };
    }
  }

  const pendingCount = await db.countPendingResearchQueue(config);
  if (pendingCount >= config.researchQueueMaxPending) {
    return { queued: false, reason: `queue is full (${pendingCount}/${config.researchQueueMaxPending} pending)` };
  }

  const row = await db.insertResearchQueueEntry(config, {
    topic,
    domain: input.domain,
    originSessionId: input.originSessionId,
    triggerSource: input.triggerSource,
  });
  return { queued: true, id: row.id };
}

export interface DrainResult {
  attempted: number;
  succeeded: number;
  failed: number;
  // Per-item summary for anything that actually finished researching this
  // drain, for a caller that wants it without a second query back into
  // research_sessions. Empty for the non-learning-mode drain path
  // (idle/overnight), which has no caller that needs it.
  completed: { topic: string; summary: string }[];
}

// The self-learning research queue's read/drain path. Called from
// event-bus's wake-event trigger (POST /calendar/poll-check). The GPU-
// touching work (rank+extract per topic) still runs strictly sequentially
// - one topic's full agent-loop run finishes before the next one starts -
// since this machine's GPU has no spare VRAM for parallel inference (see
// web-search.ts's fetchCandidatePassages/rankPassages split for the full
// reasoning). But the search/page-fetch half of each claimed item is pure
// network I/O, so the whole claimed batch's prefetch runs concurrently via
// Promise.all below, before the sequential loop - a real wall-clock win on
// a multi-item drain (the idle/overnight path already claims up to several
// at once) with zero added GPU contention. Each item's completion uses
// deferNotify:true, so it folds into event-bus's existing overnight-digest
// bullet list (getPendingDigestEvents) rather than needing any new
// notification path.
//
// learningModeSessionId is set only by event-bus's /learning-mode/tick
// (see docs/learning-mode.md) - when present, a learning_mode-sourced item
// gets real-time "starting.../found.../next I want to look into..." posts
// into that chat thread as it goes, not just a single end-of-drain summary.
// Deliberately no cooldown on these: the user explicitly opted into a
// chatty, continuous mode, and the real pacing is already structural - one
// topic per tick, sequential, each a genuinely slow multi-step research
// run - not something that needs an artificial throttle layered on top.
export async function drainQueue(
  config: Config,
  limit: number,
  learningModeSessionId?: string,
  learningModeFocus?: string,
): Promise<DrainResult> {
  const claimed = await db.claimNextResearchQueueEntries(config, limit);
  let succeeded = 0;
  let failed = 0;
  const completed: { topic: string; summary: string }[] = [];

  // Parallel I/O-only phase - no Ollama call, so no GPU contention risk
  // regardless of batch size. Prefetched for every claimed item up front
  // even though some may turn out "already known" below and never use
  // it - cheap network work, and still strictly faster in the common case
  // than fetching one at a time inside the sequential loop.
  const prefetchResults = await Promise.all(
    claimed.map((item) => prefetchResearchCandidates(config, item.topic)),
  );
  const prefetchByItemId = new Map<number, CandidateBatch>(claimed.map((item, i) => [item.id, prefetchResults[i]]));

  for (const item of claimed) {
    const isLearningMode = item.trigger_source === "learning_mode";
    if (isLearningMode && learningModeSessionId) {
      await notifySession(config, learningModeSessionId, `Starting to research "${item.topic}"...`);
    }

    try {
      // Real gap found via live testing: a topic learning mode just
      // seeded (and already verified novel via proposeSeedTopic's
      // stricter check - see branch-topics.ts) still got flagged
      // "already known" here, because this check used checkKnowledge's
      // permissive global overlap (default 1), not the stricter bar that
      // already cleared it moments ago. For learning_mode items, reuse
      // the same stricter check instead of re-litigating with a more
      // permissive one. Non-learning_mode items (idle/overnight,
      // chat/goal-seeded) keep the original checkKnowledge call -
      // out of scope to retune that broader path right now.
      const alreadyKnown = isLearningMode
        ? await isGenuinelyAlreadyKnown(config, item.topic)
        : (await checkKnowledge(config, { query: item.topic, domain: item.domain ?? undefined })).route.source === "knowledge";
      if (alreadyKnown) {
        // Already covered by the time this got drained (e.g. a duplicate
        // topic was researched first earlier in the same drain run) -
        // nothing new to report, no digest entry needed.
        await db.updateResearchQueueStatus(config, item.id, "done");
        succeeded++;
        if (isLearningMode && learningModeSessionId) {
          await notifySession(config, learningModeSessionId, `Turns out I already knew about "${item.topic}" - no new research needed.`);
        }
        continue;
      }

      const session = await db.insertResearchSession(config, {
        topic: item.topic,
        domain: item.domain ?? undefined,
        triggerSource: item.trigger_source || "research_queue",
        originSessionId: item.origin_session_id ?? undefined,
      });

      await runWebResearchAndPersist(
        config,
        {
          query: item.topic,
          domain: item.domain ?? undefined,
          triggerSource: item.trigger_source || "research_queue",
          originSessionId: item.origin_session_id ?? undefined,
          deferNotify: true,
        },
        session.id,
        prefetchByItemId.get(item.id),
      );

      const detail = await db.getResearchSessionDetail(config, session.id);
      const ok = detail?.session.status !== "failed";
      await db.updateResearchQueueStatus(config, item.id, ok ? "done" : "failed", session.id);

      if (ok) {
        succeeded++;
        if (detail && isLearningMode) {
          const { summary, followUps } = await runLearningModeFollowUp(config, item, session.id, detail, learningModeFocus);
          completed.push({ topic: item.topic, summary });
          if (learningModeSessionId) {
            const nextText = followUps.length
              ? ` Next I want to look into: ${followUps.map((t) => `"${t}"`).join(", ")}.`
              : "";
            await notifySession(config, learningModeSessionId, `${summary}${nextText}`);
          }
        }
      } else {
        failed++;
        if (isLearningMode && learningModeSessionId) {
          await notifySession(config, learningModeSessionId, `Couldn't find anything solid on "${item.topic}" this time.`);
        }
      }
    } catch (e) {
      console.error(`research queue item ${item.id} failed:`, e);
      await db.updateResearchQueueStatus(config, item.id, "failed");
      failed++;
    }
  }

  return { attempted: claimed.length, succeeded, failed, completed };
}

// Autonomous learning mode's two extra steps on top of the plain drain
// above (see docs/learning-mode.md): auto-create and auto-approve a
// 'project' for the just-completed topic so it produces a real document
// (entity + markdown file) without a human clicking Approve - this mode is
// explicitly opted into and low-stakes, unlike skill_gap_scanner's
// proposals - then propose follow-up topics from the findings and enqueue
// them through the normal dedup gate. Both steps are best-effort: a
// failure here shouldn't flip an otherwise-successful research item to
// failed, so errors are logged and swallowed rather than rethrown.
async function runLearningModeFollowUp(
  config: Config,
  item: db.ResearchQueueRow,
  sessionId: number,
  detail: db.ResearchSessionDetail,
  focus?: string,
): Promise<{ summary: string; followUps: string[] }> {
  const topClaims = detail.findings.filter((f) => f.confidence !== "unverified").slice(0, 2).map((f) => f.claim);
  const highlights = topClaims.length ? ` Found: ${topClaims.join(" ")}` : "";
  let summary = `Finished researching "${item.topic}".${highlights}`;

  // User-requested (2026-11-28): "the goal here is to learn and become a
  // master or expert in that topic" - a focus area's subtopics now merge
  // into ONE growing mastery document (mastery.ts) instead of each
  // producing its own disconnected one. Only applies when a domain/focus
  // is actually set, since mastery is inherently a per-focus-area concept
  // - unfocused items (no domain) keep the original one-project-per-topic
  // path, unchanged.
  try {
    if (item.domain) {
      const result = await updateMasteryDocument(config, item.domain, item.topic, detail.findings);
      summary = `${summary} Updated the "${item.domain}" mastery document (#${result.documentId}).`;
    } else {
      const project = await db.insertProject(config, {
        title: item.topic,
        rationale: "Autonomously queued by learning mode.",
        origin: "amy_proposed",
        activityType: "research",
      });
      await db.updateProject(config, project.id, {
        status: "active",
        approvedAt: new Date(),
        researchQueueId: item.id,
        researchSessionId: sessionId,
      });
      const result = await consolidateProject(config, project.id);
      summary = `${summary} Wrote it up as document #${result.documentId}.`;
    }
  } catch (e) {
    console.error(`learning mode: failed to update document for queue item ${item.id}:`, e);
  }

  let followUps: string[] = [];
  try {
    const queueContext = await db.listResearchQueueByDomain(config, item.domain ?? null);
    const masteryDoc = item.domain ? await db.findMasteryDocument(config, item.domain) : undefined;
    followUps = await proposeFollowUpTopics(config, item.topic, detail.findings, focus, queueContext, masteryDoc?.markdown);
    for (const topic of followUps) {
      await enqueueTopic(config, { topic, domain: item.domain ?? undefined, triggerSource: "learning_mode" });
    }
  } catch (e) {
    console.error(`learning mode: failed to propose follow-up topics for queue item ${item.id}:`, e);
  }

  return { summary, followUps };
}
