import type { Config } from "../config.js";
import * as db from "../db.js";
import { checkKnowledge, runWebResearchAndPersist } from "./research.js";
import type { SearchResult } from "./search.js";
import { proposeFollowUpTopics } from "./branch-topics.js";
import { consolidateProject } from "./consolidate.js";

export interface EnqueueInput {
  topic: string;
  domain?: string;
  originSessionId?: string;
  triggerSource?: string;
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
  // than the two lexeme/exact checks above.
  const { route, knowledgeResults } = await checkKnowledge(config, { query: topic, domain: input.domain });
  if (route.source === "knowledge") {
    return { queued: false, reason: `already known: ${route.reason}`, alreadyKnown: true, knowledgeResults };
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
  // drain - learning mode (see below) uses this to post a proactive
  // chat-thread update without a second query back into research_sessions.
  // Empty for the non-learning-mode drain path (idle/overnight), which has
  // no caller that needs it.
  completed: { topic: string; summary: string }[];
}

// The self-learning research queue's read/drain path. Called from
// event-bus's wake-event trigger (POST /calendar/poll-check), sequentially
// (not parallel) to bound Ollama load during an idle/overnight run - one
// topic's full agent-loop run finishes before the next one starts. Each
// item's completion uses deferNotify:true, so it folds into event-bus's
// existing overnight-digest bullet list (getPendingDigestEvents) rather
// than needing any new notification path.
export async function drainQueue(config: Config, limit: number): Promise<DrainResult> {
  const claimed = await db.claimNextResearchQueueEntries(config, limit);
  let succeeded = 0;
  let failed = 0;
  const completed: { topic: string; summary: string }[] = [];

  for (const item of claimed) {
    try {
      const { route } = await checkKnowledge(config, { query: item.topic, domain: item.domain ?? undefined });
      if (route.source === "knowledge") {
        // Already covered by the time this got drained (e.g. a duplicate
        // topic was researched first earlier in the same drain run) -
        // nothing new to report, no digest entry needed.
        await db.updateResearchQueueStatus(config, item.id, "done");
        succeeded++;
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
      );

      const detail = await db.getResearchSessionDetail(config, session.id);
      const ok = detail?.session.status !== "failed";
      await db.updateResearchQueueStatus(config, item.id, ok ? "done" : "failed", session.id);

      if (ok) {
        succeeded++;
        if (detail && item.trigger_source === "learning_mode") {
          const summary = await runLearningModeFollowUp(config, item, session.id, detail);
          completed.push({ topic: item.topic, summary });
        }
      } else {
        failed++;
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
): Promise<string> {
  let summary = `researched "${item.topic}"`;

  try {
    const project = await db.insertProject(config, {
      title: item.topic,
      rationale: `Autonomously queued by learning mode${item.domain ? ` (${item.domain})` : ""}.`,
      domain: item.domain ?? undefined,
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
    summary = `researched "${item.topic}" and wrote up document #${result.documentId}`;
  } catch (e) {
    console.error(`learning mode: failed to auto-create/consolidate project for queue item ${item.id}:`, e);
  }

  try {
    const followUps = await proposeFollowUpTopics(config, item.topic, detail.findings);
    for (const topic of followUps) {
      await enqueueTopic(config, { topic, domain: item.domain ?? undefined, triggerSource: "learning_mode" });
    }
  } catch (e) {
    console.error(`learning mode: failed to propose follow-up topics for queue item ${item.id}:`, e);
  }

  return summary;
}
