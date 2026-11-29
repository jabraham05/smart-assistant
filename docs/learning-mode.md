# Autonomous learning mode (manually toggled continuous research/branch/document loop)

Part of the [Smart Assistant](../README.md) project. Builds directly on
[`docs/knowledge-engine.md`](knowledge-engine.md)'s self-learning research
queue (`research_queue`/`drainQueue`/`consolidateProject`/`createEntity`)
rather than a new pipeline — see that file for the queue/consolidation
machinery this reuses as-is. See
[`docs/idle-reflection.md`](idle-reflection.md) for the sibling autonomous
workflow this is deliberately *not* gated like: idle_reflection only runs
when the user is idle and messages at most once a day; learning mode is
explicitly opted into and runs continuously, narrating as it goes, until
explicitly turned off.

**2026-11-28 — real-time narration, no message cooldown.** Live testing
surfaced that the original design (a single post-drain summary, gated by a
`LEARNING_MODE_MESSAGE_MIN_MINUTES` cooldown) didn't match what was asked
for: *"I am starting learning, I will research this: this is what I found,
I want to explore this, so on and so forth."* Replaced with real-time
per-topic posts straight from `drainQueue` itself (not a once-per-tick
summary built in event-bus after the fact) - see "Real-time narration"
below. The cooldown is gone entirely: the user explicitly opted into a
chatty, continuous mode, and artificially throttling it defeated the
point. The `scanner_state` row from the superseded cooldown
(`postgres/init/33-add-learning-mode-message-state.sql`) is left in place,
unused, same "don't delete an applied migration, just stop referencing it"
precedent `knowledge-engine.md` already established for
`research_pipeline`'s old tables.

**2026-11-27 — built from the user's own framing**: *"an autonomous
learning mode, this is just a continuous stream of messages. She can find
things she wants to learn, search, create documents, and then branch to
new things she might want to learn."* Manually toggled (not idle- or
schedule-only — the toggle itself is the permission to run), delivers
updates into the existing chat thread as it goes, and auto-creates a real
document per topic (an approved `project` → `consolidateProject` →
`createEntity`, skipping the human-click step for this trigger source
only, since this mode is explicitly opted into and low-stakes).

## Toggle

Singleton row, `events` database (`postgres/init/32-create-learning-mode-state.sql`):
`learning_mode_state(enabled, session_id, started_at, updated_at)`. One
global on/off, not per-thread — the mode runs continuously while on
regardless of which thread toggled it; `session_id` records which chat
thread to post proactive updates into.

`event-bus/src/db.ts`'s `getLearningModeState`/`setLearningModeState`,
exposed via `POST /learning-mode/toggle` (`{enabled, sessionId?}` —
`sessionId` required when enabling) and `GET /learning-mode/status`.

`skills-mcp/src/tools/learning-mode-control.ts` registers the chat-invoked
`learning_mode_control` tool (`{enabled: boolean}`), scoped in its
description to explicit "start/stop learning mode" requests — distinct
from `research_task`'s single-topic, non-continuous ask. POSTs directly to
event-bus's toggle route with the live `chatSessionId` threaded in the same
way `research_task`/`goal_manage` already do.

## Continuous drain loop

`n8n/workflows/learningmode0001.json` — a pure Schedule Trigger (every 2
min) → `POST event-bus:3004/learning-mode/tick`, same "n8n is just a cron,
all real logic lives in event-bus" shape as `idlereflection0001`/
`calendarwatch0001`. Needs building/publishing in the n8n UI and exporting
per this repo's convention (`n8n/workflows/README.md`) — the JSON
committed here mirrors the existing workflows' exact shape as a reference,
not a substitute for that step.

`POST /learning-mode/tick` (`event-bus/src/index.ts`):
1. If disabled, `{skipped: "disabled"}`.
2. Reuses `getWorkLevel` exactly as the idle-reflection/research-queue-drain
   paths already do — an active coding/research task means Amy is busy, so
   this defers rather than piling on more background Ollama load. No
   idle/time-based gate beyond that: the toggle itself is the permission to
   run continuously, unlike `idle_reflection`'s 4h reflect / 24h message
   gates.
3. `POST knowledge-engine:3005/research-queue/drain {limit: 1}` — one topic
   per tick; the tick interval itself is the real pacing control, not the
   drain limit (contrast the idle path's drain of up to several at once
   during an overnight window).
4. If nothing was claimed (queue empty), `POST knowledge-engine:3005/learning-mode/seed-topic`
   so the mode never idles out waiting for an external seed (chat-classifier
   knowledge gaps, goal creation) to feed it. The seeded topic's own
   "starting..." narration happens on the next tick, once it's actually
   drained.

Passes the toggle's `session_id` through to knowledge-engine as
`learningModeSessionId` in the drain request body - see "Real-time
narration" below for what that drives.

`drainQueue`'s own sequential claim-and-run loop (unchanged) already
prevents overlapping research runs regardless of tick cadence — no new
concurrency control needed here.

## Focus (user-steered topics)

**2026-11-28 — live-verified gap**: the first autonomously-seeded topic
("Synthetic Biology in Sustainable Agriculture") had zero grounding in the
user - `proposeSeedTopic` only avoided repeating recent entities, nothing
tied it to their actual interests. Added `learning_mode_state.focus`
(`postgres/init/34-add-learning-mode-focus.sql`) - free text like "AI
developments and technology," set via `learning_mode_control`'s optional
`focus` param (extracted by the model from whatever the user said when
starting, e.g. "start learning mode, focus on AI and tech" - omitted on a
bare "start learning mode" carries the existing focus over rather than
clearing it) or the toggle endpoint directly.

Threaded through both branch-topics functions:
- `proposeSeedTopic(config, focus?)` - swaps in a focused system prompt
  instructing the model to only suggest topics within/related to the
  focus area, still avoiding repeats of recently-researched entities.
- `proposeFollowUpTopics(config, topic, findings, focus?)` - same
  constraint applied to branching, so a tangential finding doesn't drag
  the mode outside the focus area just because it was mentioned.

`focus` flows: toggle → `learning_mode_state.focus` → tick passes
`learningModeFocus` to both `/research-queue/drain` and
`/learning-mode/seed-topic` → `drainQueue`/`proposeSeedTopic`. No focus set
= original unconstrained behavior (any novel topic), same as before this
was added.

**2026-11-28 — prioritize usefulness over trivia, grounded in active
goals.** Live testing with a focus set surfaced a real quality gap: topics
picked within the focus area were genuinely on-topic but not useful -
"Neuromorphic Computing Chips for Low-Power Edge AI Devices" produced real
findings (chip power-consumption figures in picojoules) that are
interesting but not something the user could act on. The user's own
framing: prioritize information that's useful and can help the user,
branch out from there. Both `proposeSeedTopic` and `proposeFollowUpTopics`
now share a `USEFULNESS_INSTRUCTION` clause weighting "could help someone
decide, solve a problem, learn a skill, choose a tool" over academic/trivia
angles on the same subject. `proposeSeedTopic` is also now grounded in the
user's actual active goals (`GET {eventBusUrl}/goals?status=active` - the
closest existing signal for "useful to this specific person"), preferring
a topic connected to a real goal when one plausibly exists, best-effort
(an unreachable event-bus just loses this one grounding signal for that
tick, doesn't block seeding).

**Same session, a second real gap**: with an active exam-prep goal, every
tick's seed attempt independently re-derived "how to study for the exam"
from the goal and got rejected as already-covered (a real document already
existed from researching that exact goal earlier) - the model has no
memory of its own prior attempt within a single call, so it kept circling
back to the same obvious angle instead of trying something different.
`proposeSeedTopic` now retries internally (`MAX_SEED_ATTEMPTS = 4`),
verifying novelty itself via `checkKnowledge` before returning, and feeding
each round's rejected topics back into the next attempt's prompt as "don't
repeat these." One call now either returns something genuinely new or
gives up for this tick, instead of wasting a full tick cycle finding out
one already-covered topic at a time.

**Still not enough on its own**: feeding back rejected *phrasings* didn't
stop the model from re-deriving the same angle on the same goal every
attempt - closely-worded variations of "how to study for the exam" all
collided with the one already-researched document regardless of wording.
After 2 rejections within a call, the goals section of the prompt is
replaced entirely with an instruction to ignore the user's goals and pick
something useful-but-unrelated within the focus area, rather than trusting
the model to notice on its own that it should pivot away from the goal.

**Even after that fix, still 100% rejected**: added a debug log and found
four *completely unrelated* candidate topics (a Porsche oil change, cloud-
native microservices migration, LLM hallucinations in legal filings, exam
prep) all scored the identical `0.0164` and all got flagged "already
known." Root cause: `checkKnowledge`'s global `minKeywordOverlap` (default
1, tuned for the live `knowledge_lookup` chat tool's natural-language
questions) is far too permissive for a topic generator's long, many-clause
sentences - sharing even one generic word ("techniques," "guide,"
"accuracy") anywhere across 400+ chunks in 15 documents is enough to pass.
Not a goal-specific quirk, a 100% false-positive rate on the verification
step itself. Rather than retuning the global config (used by the live
chat tool and `research_queue`'s own dedup - too much blast radius to
touch blind), `proposeSeedTopic` now does its own stricter local check:
`isGenuinelyAlreadyKnown()` in `branch-topics.ts` calls `search()` +
`decideRoute()` directly with `SEED_TOPIC_MIN_KEYWORD_OVERLAP = 3`, not
`checkKnowledge`'s shared global-config path.

**Still rejected after that fix - a second, redundant check**:
`proposeSeedTopic`'s stricter verification correctly passed, but
`/learning-mode/seed-topic`'s own call to `enqueueTopic()` runs its *own*
independent `checkKnowledge` call (the permissive global overlap=1) as
part of its normal dedup gate, re-rejecting the already-verified-novel
topic anyway. `EnqueueInput` gained `skipAlreadyKnownCheck` (set only by
`/learning-mode/seed-topic`) - skips just the already-known routing check
inside `enqueueTopic`, leaving its exact-match/overlapping-pending dedup
checks (a different concern: duplicate queue entries, not already-known
content) running as normal.

**A third occurrence of the same bug, inside `drainQueue` itself**: with
both fixes above in place, a freshly-seeded, already-verified-novel topic
("How to use reinforcement learning techniques to generate personalized
exam practice problems...") still came back "already knew about this, no
new research needed" and skipped research entirely - live-verified via the
real chat messages that landed (`Starting to research...` immediately
followed by `Turns out I already knew about...`, no `Finished
researching...` in between). Root cause: `drainQueue`'s own top-of-loop
"is this already covered" check (right after the `Starting to research`
post) is a *third* independent call to `checkKnowledge`'s permissive
global overlap, unrelated to either of the first two call sites. For
`learning_mode` items specifically, this now calls the exported
`isGenuinelyAlreadyKnown` (same stricter bar) instead - non-`learning_mode`
items (idle/overnight, chat/goal-seeded) keep the original `checkKnowledge`
call, left alone as out of scope for this pass.

## Real-time narration

Unlike the plain idle/overnight drain path (one summary at the very end,
folded into the next digest), a `learning_mode`-sourced item posts directly
into the toggle's chat thread at each real beat, straight from
`research-queue.ts`'s `drainQueue` (not built up and sent once by
event-bus after the whole tick returns):
- The moment an item is claimed: `Starting to research "X"...`
- If it turns out already known: `Turns out I already knew about "X" - no
  new research needed.`
- On completion: a summary built from up to 2 of the topic's grounded
  findings' actual claims, the auto-created document id, and - if
  `proposeFollowUpTopics` returned any - `Next I want to look into: "Y", "Z".`
- On failure: `Couldn't find anything solid on "X" this time.`

All via a new generic `notifySession(config, sessionId, summary)` in
knowledge-engine's own `notify.ts` (mirrors event-bus's `notify.ts`
function of the same name - same small-cross-service-duplication
convention already used for `n8nPool`/`getN8nPool` elsewhere), since
learning mode's target thread is the toggle's `session_id`, not any one
topic's `origin_session_id` (branched/seeded topics have none). No
cooldown on any of these - the real pacing is structural (one topic per
tick, sequential, each a genuinely slow multi-step research run), not
something that needs an artificial throttle layered on top.

## Branching into follow-up topics

New `knowledge-engine/src/engine/branch-topics.ts`:
- `proposeFollowUpTopics(config, topic, findings)` — one Ollama call
  (`config.researchModel`, same model `consolidate.ts` already uses) over a
  completed topic's verified findings, returning 0-3 concrete follow-up
  topics or none if nothing specific stands out.
- `proposeSeedTopic(config)` — used only by `/learning-mode/seed-topic` when
  the queue is empty; lightly grounded on the 10 most recent `entities`
  (type `project`) so it doesn't repeat itself tick to tick.

Wired into `research-queue.ts`'s `drainQueue`, gated on
`trigger_source === "learning_mode"` (the column already existed, free
text, no migration needed) so the pre-existing chat/goal-seeded queue
behavior is completely unaffected — branching and auto-document-creation
are new, learning-mode-only behavior. Every follow-up candidate still goes
through `enqueueTopic`'s existing dedup gate (exact match, lexeme-overlap,
already-known check) — no second dedup mechanism.

## Auto document creation per topic

`drainQueue`'s new `runLearningModeFollowUp()` helper: for a
`learning_mode`-sourced item that just finished researching, creates a
`project` row directly in the `active` state (skipping the normal
`proposed` → human-approve step, for this trigger source only) wired to the
just-completed `research_session_id`, then immediately calls the existing
`consolidateProject()` — the same function the `/amy` dashboard's "Mark
done" button already calls, just invoked in-process instead of by a click.
This reuses `createEntity` (via `consolidate.ts`'s
`recordConsolidatedEntity`) completely unchanged: every learning-mode topic
gets a real document (Postgres `documents` row + markdown, plus an
`entities` row + knowledge-store file) with no new document-writing logic.

Both the project-creation+consolidation step and the follow-up-topic step
are best-effort: a failure in either is logged and swallowed rather than
flipping an otherwise-successful research item to `failed`.

## Tool exposure (agent-service)

`learning_mode_control` is a skills-mcp tool, but agent-service (the live
chat path - see the project's own "chat-orchestrator is rollback-only"
convention) decides which tools the model is even shown via
`respond.py`'s `GROUPS` dict, keyed off a separate classifier category, not
skills-mcp's own registration. Added to `GROUPS["self-growth"]` plus a
clause in `RESPOND_INSTRUCTIONS`'s category description so "start/stop
learning mode" phrasing actually lands in that category - this is a real,
live-verified gap found during rollout: the tool existed and worked when
called directly, but the model never called it because it was never told
the category existed or that the tool was in it. Also added to
`safety_net.py`'s `ACTION_TOOLS` (a real side-effecting tool, same
confabulation-detection convention as `project_propose`/`research_task`).

**2026-11-28 — the prompt clause alone still wasn't enough, live-verified
from the iOS app**: "can you start learning mode please" classified to
`groups=[]` - the classifier (an LLM call, this project's own documented
qwen3.5:9b tool-selection reliability gap) simply didn't pick `self-growth`
despite the added instruction text. Same "don't trust the model to be
disciplined when a deterministic constraint can enforce it instead"
pattern as every other guard in `_normalize_output` (standing-instruction
detection, explicit-lookup detection, etc.) - added `LEARNING_MODE_INTENT`,
a narrow regex matching only explicit start/stop/enable/disable + "learning
mode" phrasing (not any mention of "learning" in general), forcing
`self-growth` + `multi_turn=True` deterministically.

## Known v1 gap, accepted

Both `notifySession()` implementations (event-bus's and knowledge-engine's)
only write into Postgres (`n8n_chat_histories`) and Honcho's session
history — chat-ui has no websocket/SSE
(`useEvents.ts`/`ChatWindow.tsx` are refresh-on-demand only), so a message
posted mid-learning-mode will not appear live in an already-open browser
tab. It shows up the next time that thread is reloaded/reopened. Accepted
for v1 rather than adding chat-ui polling — see the plan this was built
from for the trade-off this was weighed against.

## Config

No new config beyond what shipped originally - the message cooldown config
(`LEARNING_MODE_MESSAGE_MIN_MINUTES`) was removed, see "real-time
narration" above. `branch-topics.ts` reuses `config.researchModel` and
`config.ollamaHost` as-is.

## Curriculum planning (vs. picking one topic at a time)

**2026-11-28 — user feedback**: *"I don't know if just blindly researching
topics is a good idea... say learn about robotics, it should plan out what
is needed to learn, then explore those topics, with that knowledge what
else should I look into next."* Before this, every topic (seeded or
branched) was decided one at a time with no notion of an overall
curriculum - the first thing learning mode did with a fresh focus was pick
one arbitrary subtopic, not a deliberate plan.

`learning_mode_state.plan_focus` (`postgres/init/35-add-learning-mode-plan-focus.sql`)
tracks which focus string the current curriculum was generated for. In
`/learning-mode/tick`, before the normal drain/seed logic, if
`state.focus && state.focus !== state.plan_focus`: calls knowledge-engine's
new `POST /learning-mode/plan-topics {focus}`, which runs `planCurriculum`
(`branch-topics.ts` - one Ollama call breaking the focus area into 5-8
concrete, ordered subtopics, fundamentals first, same `USEFULNESS_INSTRUCTION`
bias as seeding/branching) and enqueues each subtopic that passes
`isGenuinelyAlreadyKnown`'s stricter check through the normal `enqueueTopic`
dedup gate (`skipAlreadyKnownCheck: true`, same reasoning as the single-seed
path). A tick that just planned returns early rather than also draining -
the planned subtopics' own "starting..." narration happens on the next
tick, once they're actually drained, same precedent as the single-seed
path.

**Real bug found via live testing, same session**: two near-simultaneous
ticks (a manual test call racing the n8n cron's automatic one) both read
`plan_focus` as stale before either had written it, so both independently
called the expensive `plan-topics` endpoint and enqueued two different
(LLM-nondeterministic) subtopic lists for the same focus - two separate
"Here's my plan for..." messages landed in the chat thread for one
`robotics` focus. `setLearningModePlanFocus` (plain read-then-later-write)
was replaced with `claimLearningModePlanFocus` - a single atomic
`UPDATE ... WHERE plan_focus IS DISTINCT FROM $1 RETURNING plan_focus`
that re-checks staleness at write time, not just when the request first
read state several round-trips earlier. A tick that loses the claim (0
rows returned) skips calling `plan-topics` entirely rather than just
skipping the record-keeping afterward.

A focus change (toggle with a new `focus` string) naturally makes
`plan_focus` stale (new `focus` != old `plan_focus`) with no extra reset
logic needed - the next tick re-plans for the new subject automatically.

**Deliberately not a second mechanism**: once the planned subtopics are
exhausted, the queue empties out and falls back to the existing
`proposeSeedTopic`/`proposeFollowUpTopics` adaptive continuation (goal-
grounded, usefulness-biased, self-correcting retry loop) exactly as before
- this only adds the upfront "break it down into a curriculum" step, not a
parallel branching system. The user's "with that knowledge what else
should I look into next" was already satisfied by `proposeFollowUpTopics`;
the planning step was the actual gap.

## Mastery documents: depth over breadth

**2026-11-28 — user feedback, after reviewing the overnight run's output**:
*"the goal here is to learn and become a master or expert in that topic, is
this the right way to do this?"* It wasn't - every subtopic produced its
own disconnected document, and branching always reached for new adjacent
subject matter, which surveys a neighborhood rather than building
expertise in one thing. Two changes:

**One document per focus area, not one per subtopic - section-aware, not
whole-document rewrites.** New `knowledge-engine/src/engine/mastery.ts`'s
`updateMasteryDocument(config, focus, topic, findings)`: finds-or-creates a
single `documents` row per focus (`domain = focus`, `kind = 'mastery'`, via
new `db.findMasteryDocument`). The first version of this merged new
findings by feeding the whole accumulated document (capped) back into one
"rewrite everything" call - flagged at the time as a real scaling risk (a
large document could lose old content on a later rewrite) and fixed before
it happened, per the user's own request: figure out whether new findings
belong to an existing section, need a new section, or are substantial
enough to deserve their own separate document, then only touch what
actually needs to change.

Sections are stored as `{heading, content}[]` in `documents.metadata` (new
`db.setDocumentMetadata` - a free-form JSONB column, no new table needed);
`documents.markdown` is deterministically re-rendered from the sections
list every time, so every existing reader of `.markdown` keeps working
unchanged. Two Ollama calls per update, both bounded regardless of how
large the document has grown: `decidePlacement` sees only section
*headings* plus a ~150-char gist of each (never full content) and returns
`update_section` (pick an existing heading), `new_section` (propose a new
one), or `separate_document` (propose a title for a standalone write-up);
`synthesizeSection` then touches only the one section actually being
written - either rewriting it with the new findings merged in, or writing
it fresh. A `separate_document` decision creates a real standalone
`documents` row (`kind: 'mastery_subtopic'`, linked via
`metadata.parentDocumentId`) for subtopics big enough to warrant their own
full write-up, and leaves a short pointer section in the root document
("See the dedicated document on X - document #N - for full depth") so the
root stays a complete map of everything learned rather than silently
missing something.

Only applies when an item has a domain/focus set; unfocused items keep the
original one-project-per-topic path unchanged. Entities follow the root
document's shape - `entities.ts` gained `updateEntityFile` (overwrite an
existing entity's file in place) alongside the existing create-only
`createEntity`, so there's one `mastery_topic` entity per focus area, kept
in sync with the root document's re-rendered markdown on every update.

**Depth-priority branching.** New `DEPTH_PRIORITY_INSTRUCTION`
(`branch-topics.ts`), added to both `proposeFollowUpTopics` and
`proposeSeedTopic`'s focused prompt: shown the mastery document's current
content, instructed to prefer deepening/filling a gap in an existing
section over starting a new tangential one, unless there's a clearly
important gap a real expert in the subject would be expected to know.
`proposeFollowUpTopics` gained an optional `masteryMarkdown` param (an
excerpt of the current document); `proposeSeedTopic` fetches it itself via
`findMasteryDocument` when a focus is set.

## Chat header toggle (chat-ui)

Alongside the chat-invoked `learning_mode_control` tool, a direct checkbox
in `ChatWindow.tsx`'s header bar (next to "agent registry"/"session
activity") - `useLearningMode.ts` hook, `/api/learning-mode` proxy route
(`GET` status, `POST` toggle), same pattern as the existing events/registry
panels in `lib/event-bus-client.ts`. Added because the user wanted a
guaranteed way to flip it that doesn't depend on the classifier routing
phrasing correctly every time.

## Queue awareness for branching/seeding

**2026-11-28 — user feedback**: *"the next thing it researches needs to be
added to a queue or list, so based on the plan and the next thing... it
can decide where to go next, while still making sure all things are
[covered]."* The queue's FIFO ordering already guaranteed planned
curriculum subtopics drain before any later-branched topic (inserted
earlier = claimed first - `claimNextResearchQueueEntries`'s `ORDER BY
created_at ASC`), but `proposeFollowUpTopics`/`proposeSeedTopic` had no
visibility into what was actually still pending or already done for the
focus area when deciding what's next - they only reacted to the single
most-recently-completed topic in isolation, with no sense of the rest of
the plan.

New `db.listResearchQueueByDomain(config, domain)` (`domain IS NOT
DISTINCT FROM $1`, so unfocused/null-domain topics still group together)
returns `{pending, done}` topic lists for a focus area. Threaded into
`proposeFollowUpTopics` as an optional `queueContext` param (fetched in
`runLearningModeFollowUp` for the just-completed item's own domain) and
into `proposeSeedTopic` (merged with its existing entity-based "recently
researched" list) - both prompts now explicitly list what's already
queued/in-progress and already completed, instructed not to propose
anything that duplicates or closely overlaps either, even if worded
differently. This is additional context for the same existing calls, not
a second dedup mechanism - `enqueueTopic`'s own exact/overlap/already-known
checks still run as the final gate regardless.

## Parallel search/fetch across a drained batch

**2026-11-28 — user feedback on efficiency**: moved to
[`docs/knowledge-engine.md`](knowledge-engine.md)'s own dated entry - this
is a `drainQueue`-wide change (shared with the idle/overnight path), not
learning-mode-specific. Short version: the GPU has no spare VRAM for
parallel inference, but the search/fetch half of research is pure network
I/O, so it now runs concurrently across a whole claimed batch while the
GPU-touching rank/extract step stays strictly serial. Learning mode itself
still claims one topic per tick, so it doesn't see a wall-clock win from
this yet - that needs a separate decision to raise its per-tick batch size.

## Verification

Toggle on (via chat or the header checkbox) → manually fire a tick
(`POST /learning-mode/tick`) → watch the queue drain and real-time messages
land in the thread for each beat (starting/found/next) → confirm a document
appears (`GET /entities?type=project`) and follow-up topics get queued
(`GET /research-queue?status=pending`, `trigger_source: "learning_mode"`)
→ toggle off and confirm a subsequent tick returns `{skipped: "disabled"}`.
