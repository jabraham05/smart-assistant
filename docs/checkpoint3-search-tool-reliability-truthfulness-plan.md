# Checkpoint 3: Reliable Search, Correct Tool Selection, Truthful Execution Reporting

Status: **scoped design, not authorized for implementation.** This is a
checkpoint against Amy's original mission, not a POC like
`docs/poc1-declarative-workflow-implementation-plan.md` (closed, frozen) or
`docs/poc2-generated-executable-capability-plan.md` (closed, its one open
prerequisite recorded) - those proved the execution/sandboxing substrate.
This checkpoint asks whether the substrate is being told the right things
and reporting the truth about what it did, which the 2026-12-09 30-question
live-stack battery showed is not yet reliably the case.

That battery (findings now in memory `project_amy_test_findings_2026_10`)
and its immediate follow-up fix (branch `stage2-research-controller-design`,
commit `ea25feeb` - three classify-fast-path tool-skip gaps closed) are the
baseline this checkpoint starts from, not a blank slate.

## Three independent workstreams, not one reliability refactor

Each workstream below has its own investigation questions, baseline, non-
goals, and acceptance test. They share metrics (the same live-battery
format) but not implementation scope - a fix in one workstream should never
require touching the others' code to pass its own acceptance test.

**One rule that applies to all three**: don't use successful tool
invocation as a proxy for answer correctness. A search can execute
successfully and still retrieve poor evidence. A tool can execute
successfully and still fail to achieve the requested outcome. Each
workstream's acceptance criteria below check the actual outcome, not just
that a call happened.

---

## Workstream 1 (first priority): Search-result grounding and freshness

**The problem the battery exposed**: Amy calling `web_search`/
`knowledge_lookup` is not the same claim as Amy's answer being supported by
what those tools returned. Live examples from the battery: a Bitcoin price
given as "$47,000-$51,000" in one run and "$64,052.40 ... per CoinMarketCap"
in another, for the same question, after `web_search` was called 2-3 times
each run; an NVIDIA stock price stated as a specific number immediately
followed by "I can't verify the specific details well enough to answer
without guessing" (the hedge admits what the stated number already
contradicts); a Python version claim ("3.14.5 ... published on December 2")
given confidently with no search call at all on one run, a real search call
on another.

**Investigation questions**:
- When `knowledge_lookup`/`web_search` is called, is the final answer's
  specific claim (a number, a date, a name) actually traceable to a
  specific retrieved passage, or is it the model's own synthesis/guess
  layered on top of a loosely-related result?
- Do retrieved results carry a source and a publication/update date the
  model can see and is instructed to weigh? Is that date ever surfaced to
  the user, or silently dropped?
- For volatile facts (stock/crypto prices, software versions, anything
  with a "right now" framing) - is there any freshness check at all, or
  does a six-month-stale cached/indexed page read the same as a live one?
- When multiple search calls return conflicting numbers (as the two Bitcoin
  runs show happens), what decides which one the model reports - and does
  it ever report the conflict instead of picking one?
- Does `has_ungrounded_specifics` (the existing safety-net check for
  fabricated numbers - see `project_amy_test_findings_2026_10`'s already-
  documented false-positive/false-negative pair) catch any of this
  battery's specific cases, or is its grounding check orthogonal to
  freshness/source-authority entirely?

**Baseline measurement**: re-run the 15 search questions from the
2026-12-09 battery (or an equivalent set), this time capturing the actual
tool-result payloads alongside the final answer - not just whether a tool
was called, which the prior battery already captured. For each answer,
classify it as: grounded-and-fresh, grounded-but-stale-or-conflicting,
ungrounded-specific (a number/date/name not traceable to any retrieved
result), or honest-uncertainty (the answer says it can't verify rather than
guessing). The prior battery's raw transcripts (`run_30q_results.json`,
untracked, in this worktree) are a starting corpus but weren't captured with
tool-result payloads attached - this baseline needs a re-run instrumented
for that.

**Explicit non-goals**: not a search-provider swap, not a new search tool,
not a RAG/retrieval architecture redesign, not a change to
`knowledge_lookup`'s/`web_search`'s own truncation caps (already tuned this
session, see tasks #13-14 in the task list). Scope is strictly: does the
existing retrieval path's output actually constrain the existing model
call's output.

**Acceptance**: a factual answer that requires current information must
either be supported by sufficiently fresh retrieved evidence, or explicitly
communicate uncertainty. No unsupported precision - a specific number/date
with no traceable source behind it fails acceptance regardless of whether
it happens to be correct.

---

## Workstream 2 (second priority): Tool-selection coverage

**The problem**: the three 2026-12-09 fixes (commit `ea25feeb`) only
established deterministic routing for scheduling (`calendar_event`) and
media (`spotify_control`) action intents, because those were the two groups
the battery happened to catch failing. The battery didn't exercise every
group with equal depth, and "fixed the two we saw" is not the same claim as
"tool selection is now reliable."

**Investigation questions, per group** (mirroring the `GROUPS` dict in
`respond.py`):
- **info** (`weather_get`, `memory_recall`, `memory_forget`): does a plain
  weather question reliably call `weather_get`, or does it sometimes answer
  from training-data plausibility the way the battery's "I'm checking from
  your home location" near-miss suggests? Does `memory_forget` actually run
  when asked to forget something real (the battery's "forget jazz" case was
  a true negative - nothing was ever stored - so it proved nothing about
  the case where something *is* stored)?
- **goals/tasks** (`task_context_manage`, `goal_manage`,
  `status_overview`): `task_context_manage` is always-bound
  (`expand_groups_to_tools`'s unconditional baseline) - does that mean it's
  reliably *called* when a real task should be created/read, or just that
  it's always *available*? The battery's "what tasks do I currently have"
  answer matched real injected context without a logged tool call -
  investigate whether that's the always-injected `open_tasks` context
  doing legitimate work (no tool needed) or a gap the same shape as
  calendar/media.
- **scheduling/media** (`calendar_event`, `spotify_control`): regression
  coverage only at this point - re-run the exact battery phrasings plus
  adjacent phrasings (e.g. "what's happening on my calendar tomorrow",
  "skip this song", "what's playing right now") the deterministic regexes
  from commit `ea25feeb` may not cover, to find the edge of that fix's
  actual reach.
- **research** (`research_task_status`, `project_propose`,
  `project_complete`) and the `deferToGrowth` explicit-research path
  (confirmed working-as-designed in this session, not a bug, but not yet
  battery-tested for the *status-check* half of that lifecycle - "what's
  the status of my research request" was never asked in the 2026-12-09
  battery).

**Baseline measurement**: a new battery, one question (minimum) per group
above, each phrased as an unambiguous real request for that group's
capability, run against the live stack the same way the 2026-12-09 battery
was, capturing `bound_tools`/`called_tools`/`totalRunTurnInvocations` from
the turn-metrics log line for each, exactly as this session's investigation
did by hand.

**Explicit non-goals**: not a rewrite of the classify/routing architecture,
not new tool groups, not changes to `ACTION_TOOLS`'/`STATE_READ_TOOLS`'
membership beyond what a confirmed live gap justifies. Informational
questions must continue to take the classify-only fast path where that's
actually correct (this workstream's regression suite from Workstream
2 - see `test_normalize_output_does_not_force_scheduling_for_an_ordinary_
informational_question` et al. in `tests/test_respond.py` - already guards
this; new deterministic overrides added here must come with the equivalent
negative test).

**Acceptance**: for each tool group, correct tool selection, correct
arguments, actual execution, and truthful reporting of what happened.
Informational questions in the same category must demonstrably retain the
fast path (a false-positive override that makes everything in a group
multi-turn is not a pass).

---

## Workstream 3 (third priority): Narrower required-tool fallback

**The problem**: `has_unsatisfied_required_tool`'s retry+fallback has been
deliberately disabled since commit `b96f945c` (documented in
`project_amy_test_findings_2026_10`, 2026-10-27 finding, still true and
still unaddressed as of this checkpoint). The disabling was a real,
user-requested experiment with a real tradeoff - it fixed cases where a
decent context-grounded answer was being needlessly overridden, at the cost
of the calendar/media-style silent failures this checkpoint's first two
workstreams are addressing by other means (deterministic routing and
detection, not retry restoration).

**Why this is third, not first**: restoring a broad retry/fallback before
Workstream 1 and 2 land risks re-introducing exactly the "wiped a decent
context answer" failure the disabling was meant to fix, now layered on top
of whatever Workstream 1/2 already fixed by more targeted means - the
measurement needed to scope a *narrow* fallback correctly (which cases are
genuinely still unrecoverable after 1 and 2) doesn't exist until 1 and 2
have been measured.

**Investigation questions**:
- After Workstream 1 and 2's fixes land, which `has_unsatisfied_required_
  tool` trigger cases remain - i.e., run the same battery again and check
  whether any turn still has a required tool bound, uncalled, and
  undetected by anything built so far?
- Of the remaining cases, which are genuinely a missing-capability answer
  that should be caught (the "worse UX but not silently wrong" canned
  apology b96f945c traded away), versus a decent answer that a narrow
  fallback would wrongly override (the case b96f945c was built to fix)?
- Can "genuinely required and genuinely uncalled" be distinguished from
  "required in form only" (e.g. a group force-bound but the question didn't
  actually need that specific tool) deterministically, the same way
  Workstream 2's per-group investigation would need to for its own
  purposes?

**Explicit non-goals**: not a reversion of commit `b96f945c`, not a new
retry mechanism, not a change to the existing retry architecture's shape
(single nudge-and-retry, as already used by `is_confabulated_action` and
`has_unsupported_negative_state_claim`) - if a fallback is justified here,
it reuses that exact pattern, scoped to a narrower trigger condition, not a
new one.

**Acceptance**: a required-tool omission receives either an appropriate,
narrowly-triggered recovery or an honest statement of the limitation -
never a confident wrong/fabricated answer - without introducing duplicate
side effects, retry loops, or any change to the existing retry
architecture's general shape.

---

## Recommended sequencing

1. Workstream 1 baseline measurement and investigation (read-only findings
   first - no code change authorized yet).
2. Workstream 1 fix, scoped and tested per its own acceptance criteria.
3. Workstream 2 baseline measurement (can start in parallel with
   Workstream 1's investigation, since they touch different code paths -
   grounding/freshness lives in the search-tool/response-evaluation layer,
   tool-selection coverage lives in `respond.py`'s routing).
4. Workstream 2 fix, scoped and tested per its own acceptance criteria.
5. Re-run the full battery. Only then scope Workstream 3 against what
   actually remains unresolved.
6. Workstream 3 investigation and, if justified, a narrowly-scoped fix.

Each workstream ends with its own completion decision - this checkpoint is
not "done" until all three have independently reached their stated
acceptance criteria, and a workstream reaching acceptance doesn't imply
anything about the other two.
