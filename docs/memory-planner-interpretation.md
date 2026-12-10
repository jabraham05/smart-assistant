# Planner memory interpretation (WP5, relationship-aware retrieval, continued)

Status: **implementation checkpoint, not an accepted retrieval feature.**
Both flags are off, and nothing here is enabled in production.
`MEMORY_RETRIEVAL_MODE` defaults to `legacy`. `MEMORY_INTERPRETATION_ENABLED`
defaults to off.

**Live vs benchmark.** The live relation store is empty. Results against the
populated benchmark corpus show that the architecture works. They do not show
that production already has relationship-aware memory; that needs the WP7
writer migration. The held-out evaluation set (being written separately) is
required before any acceptance decision. v1 results are development
measurements: v2 was tuned on v1.

## Shape

```
message ──► first-pass v2 search (no interpretation) ──► fast prompt
                                                             │
                         the existing judgment call (respond.py) ──► reply draft, multiTurn,
                                                             │       toolsNeeded, ... and memoryQuery
                                                             ▼
                 memory-engine: parse (strict) ─► ground in the user's data ─► guided search
                                                             │
                              routing (context_builder.apply_memory_interpretation)
                     nothing new ─► the quick reply stays eligible
                     new evidence ─► draft discarded; agent answers from the guided items only
```

There is no extra model call. The interpretation is one more field on the
call every turn already makes. The guided search runs inside `build_context`,
so no reply can be sent before it completes.

## The contract (memory-engine `src/retrieval/interpretation.ts`)

```
fromMemory       boolean
entities         ≤4 names, as said in the question
relations        ≤3 × { concept: the question's own word(s),
                        predicate: one of the user's predicates, or "",
                        subject / object: "user" | a name | "" (the side asked about) }
time             { view: current | asOf | knownAt, date: YYYY-MM-DD ("" for current) }
includeProposed  boolean
```

The interpretation is **untrusted input**. The engine handles it in two steps.

**Parse.** The parser accepts only this shape. Unknown fields, oversized
arrays or strings, a malformed predicate, and an invalid date are each a 400,
and nothing is half-applied. `includeProposed` is honoured only in the
current view.

**Ground.** The engine checks the interpretation against the requesting
user's own rows:

- A predicate must already be one of this user's predicates (any status but
  rejected).
- A relationship's concept must be words of the question.
- A name must resolve, by name or alias, to exactly one entity that is an
  endpoint of this user's relations. An ambiguous or unknown name is refused,
  never guessed.
- The **whole relationship tuple** must ground. A named endpoint that doesn't
  resolve drops the hint, and so does subject = object.
- The tuple must be **anchored**: at least one endpoint is the user or a
  resolved entity. With both sides open, any fact with that predicate would be
  credited with the question's words. That happened in the benchmark; see
  below.
- Direction is enforced. The reverse orientation is accepted only for a
  reviewed list of symmetric predicates: `married_to`, `sibling_of`,
  `neighbor_of`, `met_with`, `knows`. A fact whose bridged predicate
  contradicts the stated direction also loses the bridged words it matched
  lexically. "Who reports to me?" never returns "I report to Morgan".
- Everything refused is reported in `interpretation.ignored` with the reason.

The interpretation never adds evidence. It can only bridge the question's
word to a predicate ("coach" → `coached_by`), pick the time view, resolve a
name, or ask for proposals. Every returned item still comes from the user's
own rows and passes the same rules as any v2 search: status, time, the
relevance threshold, and the hard token budget. The interpretation itself
never reaches the prompt.

## Routing (agent-service `context_builder.apply_memory_interpretation`)

| decision | when | effect |
|---|---|---|
| `not_memory` | no memoryQuery, or `fromMemory` false | unchanged |
| `guided_rejected` / `guided_unavailable` | engine refused it (400), or the search failed | unchanged; reason logged |
| `quick` | every guided item was already in the quick reply's fast-tier pool | quick reply stays eligible |
| `agent_guided` | guided search found evidence the quick reply never saw | the draft is discarded for a neutral status line; guided results **replace** the preliminary ones (never merged); the agent answers |
| `agent_classifier` | classifier already chose the agent; nothing new | unchanged |

"Seen" means the fast-tier pool the quick reply's prompt actually contained.
A relevant item that the fast budget cut was never seen, so it counts as new.

## Flags

| flag | default | effect when off |
|---|---|---|
| `MEMORY_RETRIEVAL_MODE` (memory-engine) | `legacy` | `/search` response unchanged; any `interpretation` is ignored unread |
| `MEMORY_INTERPRETATION_ENABLED` (agent-service) | off (only the exact string `true` enables it) | no `/predicates` request; classifier schema, prompt and `/search` body byte-identical |

Interpretation is also inert while memory-engine reports `legacy` on
`/predicates`.

The prompt ceiling is tested on the actual serialized fast prompt, with the
feature on and a maximal vocabulary. The vocabulary line is capped at 1,200
characters, deterministically, and reports how many predicates were left out.

## Benchmark (v1 corpus, development measurement, 2026-12-09)

Classifier: `qwen3.5:9b`, Ollama digest `56671c2ab938…` (the full digest is
in the interpretations file), production sampling (no seed), instructions
`mq-1`. Three stages, offline, with no live data:

1. `memory-engine`: `bash scripts/memory-retrieval-benchmark.sh --mode v2 --dump-first-pass first-pass.json --out run.json`
2. `agent-service`: `python scripts/interpret_corpus.py --first-pass first-pass.json --out interpretations.json`
3. `memory-engine`: `bash scripts/memory-retrieval-benchmark.sh --mode v2 --interpretations interpretations.json --out run.json`

**What stage 2 runs.** It calls the real model on the production fast prompt.
The fast-tier pool and the prompt builder are the production ones; the clock is
frozen at the corpus "today", 2026-05-13, the day after its last turn.

Stage 2 differs from live in three ways. The persona is a placeholder. There
is no user card, knowledge, task or goal context. There is no recent
conversation.

**What stage 3 runs.** It feeds each interpretation through the engine's real
parser, the grounding, the guided search and agent-service's routing rule, and
it scores the **final** prompt set.

### Retrieval (gated, what reaches the prompt)

| run | macro P | macro R | MRR | abstention | forbidden in prompt |
|---|---|---|---|---|---|
| v2, no interpretation | 0.76 | 0.60 | 0.63 | 0.83 | 2 |
| v2 + interpretation, run 1, before the anchoring fix | 0.69 | 0.63 | 0.66 | 0.82 | 2 |
| v2 + interpretation, run 1 (anchored) | 0.75 | 0.60 | 0.63 | 0.83 | 2 |
| v2 + interpretation, run 2 (anchored) | 0.75 | 0.60 | 0.63 | 0.83 | 2 |

The anchored runs fail the same 7 acceptance checks as plain v2:
- 2 out-of-window forbidden hits;
- relationship recall;
- temporal P/R;
- contradiction P/R;
- macro recall 0.60.

**WP5 retrieval acceptance is not met.** The thresholds are unchanged.

The "before the anchoring fix" row is the only one with a gain. It came almost
entirely from **unanchored bridges**: a predicate hint with both endpoints
open. That is unsafe. For "What's Morgan Lee's phone number?" the model
emitted "phone number → `uses`", and every "X uses Y" fact reached the prompt
(false-positive precision fell from 0.75 to 0.375). Such bridges are now
refused, which removes the gain with them. Unanchored bridges made up 13 of
the 22 applied.

### Interpretation quality (separate from retrieval; existing corpus labels only)

| | run 1 | run 2 |
|---|---|---|
| classifier errors | 0 | 0 |
| parser rejections | 8 (7 dates as `YYYY-MM`, 1 predicate `"works_at / leads / reports_to"`) | 4 |
| bridges applied after grounding | 9 | 13 |
| time view correct, on time-labelled questions (10) | 0.30 | 0.10 |
| date within 45 days, on those | 0.20 | 0.10 |
| spurious temporal view on current questions | 0.07 | 0.05 |
| includeProposed: true positives / false positives / false negatives | 0 / 2 / 1 | 0 / 1 / 1 |
| predicate precision (hint is a relevant fact's predicate) | 0.53 | 0.46 |
| predicate recall, on answerable questions | 0.33 | 0.31 |
| routes: quick / agent_classifier / agent_guided / rejected / not_memory | 45 / 25 / 2 / 8 / 6 | 51 / 26 / 2 / 4 / 3 |

The grounding refused, with a reason, every part it couldn't verify. Over
run 1 that was:

| reason | count |
|---|---|
| a non-name in `entities` ("you", "2019", "user") | 20 |
| an ambiguous name | 9 |
| an unanchored bridge | 13 |
| a concept that isn't words of the question | 6 |
| a predicate the user doesn't have | 5 |

### Stability (two identical classifier runs)

| agreement | |
|---|---|
| whole interpretation identical | 8% |
| fromMemory | 94% |
| time view | 84% |
| time (view and date) | 63% |
| predicates | 38% |
| entities | 36% |
| includeProposed | 97% |
| the classifier's own `multiTurn`, i.e. quick vs agent (existing behaviour) | 73% |
| route | 57% |
| final prompt items | 98% |

### Reading

- **Safety.** The contract held. The parser, the grounding and the routing
  behaved as specified on 172 real model outputs. Nothing ungrounded, from
  another user, or rejected reached the prompt through the interpretation.
- **The limit is interpretation, not retrieval.** With this model and these
  instructions the interpretation is weak and unstable:
  - dates come back in the wrong format;
  - asOf and knownAt are confused;
  - predicates are guessed or joined into one value;
  - endpoints are left open.

  As a result it adds nothing measurable once unsafe bridges are refused.
- **Not done here, as instructed:** no prompt iteration against v1. Any
  instruction change from here would be fitted to v1, so it has to be judged
  on the held-out set.

### Candidate next steps (for review)

1. **Contract conformance in the decoding grammar**, not the prompt. This
   isn't tuning:
   - a `date` pattern (`YYYY-MM-DD` or empty);
   - `predicate` as an enum of this user's vocabulary plus "" (built per
     turn);
   - `subject`/`object` limited to "user", "", or one of the message's
     entities.

   The model would then be unable to emit the rejected shapes seen here.
2. **Instruction revisions**, judged on the held-out set only: asOf vs
   knownAt, and anchoring the relationship to the user or a named person.
3. **Sampling and model.** The interpretation is decoded with production
   sampling, and 63% time agreement across identical runs is low. Lower
   temperature for this call, or a separate small structured call, are
   product decisions. The second reverses the "no extra call" choice.

## Constrained decoding + temporal precision (instructions mq-2, 2026-12-09)

User decision: enforce the contract's shape at decoding. Server-side
parsing and grounding stay authoritative. No instruction tuning against v1,
no model or sampling change.

**Contract changes:**
- **Dates.** `time.date` is `YYYY`, `YYYY-MM` or `YYYY-MM-DD`, and the format
  is the precision.
- **Periods.** A day is an instant. A month or year is a period, and a fact is
  visible if its interval overlaps it.
- **Stricter parsing.** Nested unknown fields are now rejected too.

**Per-turn decoding schema** (agent-service `memory_query_schema`). It is built
from memory-engine `POST /interpretation-options`, which returns the user's
predicates and the names in the message that resolve to exactly one of the
user's entities:
- `predicate`: one of the predicates shown in the prompt, or "";
- `entities` / `subject` / `object`: "user", "" or an offered name;
- `time`: `{current, ""}`, or `{asOf | knownAt, a dated period}`.

I verified against the running Ollama that `enum`, `const`, `anyOf` and
`pattern` are all enforced.

**Offered names.** A phrase is offered if it is an entity's whole name or
alias (any type), or part of a **person's** name capitalised as a name. On v1
an earlier, looser rule offered "March" (from "March 2025") as the stored
value "March 9". The v1 fixture types every entity "thing", so partial first
names ("Jamie") are not offered there: 21 of 86 queries get names.

### Results (v1, development measurement; two identical runs)

Retrieval, gated (thresholds unchanged):

| run | macro P | macro R | MRR | abstention | forbidden | acceptance failures |
|---|---|---|---|---|---|---|
| v2, no interpretation | 0.76 | 0.60 | 0.63 | 0.83 | 2 | 7 |
| mq-1 unconstrained, runs 1 / 2 | 0.75 / 0.75 | 0.60 / 0.60 | 0.63 / 0.63 | 0.83 / 0.83 | 2 / 2 | 7 / 7 |
| mq-2 constrained, run 1 | 0.76 | 0.62 | 0.64 | 0.83 | 2 | 7 |
| mq-2 constrained, run 2 | 0.75 | 0.60 | 0.63 | 0.79 | 2 | 8 (+ abstention) |

No measurable retrieval change. The differences are within run-to-run noise.
**WP5 acceptance is not met.**

Interpretation **validity** (does the engine accept it):

| | mq-1 run 1 / 2 | mq-2 run 1 / 2 |
|---|---|---|
| parser rejections | 8 / 4 | **0 / 0** |
| names refused (unknown or ambiguous) | 29 / 36 | **0 / 0** |
| predicates the user doesn't have | 5 / 6 | **0 / 0** |
| concept not words of the question | 6 / 10 | 17 / 12 |
| unanchored bridges | 13 / 7 | 11 / 21 |
| bridges applied | 9 / 13 | 22 / 21 |

Interpretation **correctness** (existing corpus labels):

| | mq-1 run 1 / 2 | mq-2 run 1 / 2 |
|---|---|---|
| time view correct, on 10 time-labelled questions | 0.30 / 0.10 | **0.00 / 0.10** |
| date correct (in the stated period, or within 45 days of a stated day) | 0.20 / 0.10 | 0.00 / 0.10 |
| spurious temporal view on current questions | 0.07 / 0.05 | 0.05 / 0.04 |
| includeProposed true positives / false positives / false negatives | 0/2/1, 0/1/1 | 1/2/0, 0/2/1 |
| predicate precision | 0.53 / 0.46 | 0.47 / 0.34 |
| predicate recall, on answerable questions | 0.33 / 0.31 | 0.43 / 0.33 |

Interpretation **consistency** (agreement between two identical runs):

| field | mq-1 | mq-2 |
|---|---|---|
| whole interpretation | 8% | 15% |
| entities | 36% | **100%** |
| time view | 84% | 90% |
| time view and date | 63% | 90% |
| predicates | 38% | 24% |
| includeProposed | 97% | 94% |
| fromMemory | 94% | 92% |
| classifier's own quick/agent choice (existing behaviour) | 73% | 79% |
| route | 57% | 66% |
| final prompt items | 98% | 94% |

### Reading

- **Validity was fixed; correctness was not.** Every interpretation now parses,
  and every name and predicate is one the user has. What the model means is
  no better:
  - it confuses `asOf` with `knownAt`; "Where was I living in March 2025?"
    came back as `knownAt 2025-03` three runs out of three;
  - it now often answers `current` for past-time questions (the grammar
    makes `{current, ""}` the easy branch);
  - where it does give a date, it now uses the question's precision
    (`2025-03`, `2019`), so that part of the change works.
- **Constraints turn detectable errors into plausible ones.** In a direct probe:
  - an empty date became an invented date;
  - an impossible date became a nearby valid one;
  - an unknown predicate became a wrong known one.

  On v1 the visible case is q-rel-09, "Who is my brother married to?" (no
  answer in memory). The model mapped "brother" to `married_to` with the user
  as subject. That passes every check: the predicate is the user's, "brother"
  is in the question, and the relationship is anchored. The user's own
  marriage fact reached the prompt. **Grounding verifies shape and ownership,
  not meaning.** A grammar-valid interpretation is not a correct one.
- **Stability is mixed.** Entity and time agreement rose because there are
  fewer free choices. Predicate agreement fell (38% to 24%), because the
  model now always picks *some* listed predicate.
- **The general judgment call is unstable too.** The classifier's own
  quick/agent choice agrees 73–79% across identical runs. As the user noted,
  memory retrieval should not be made to compensate for that.

### Status

- **Kept:** the engine and classifier integration, constrained decoding,
  temporal precision.
- **Not done:** no instruction tuning on v1. The model and sampling are
  unchanged. Both flags stay off.
- **Next:** the held-out set, authored from
  `evaluation/memory-retrieval/authoring/v1-catalog/`. It contains no v1
  questions, labels or results. Score the interpretation field by field:
  - entities and ambiguity;
  - relationship meaning and direction;
  - time view and precision;
  - proposals vs current facts;
  - abstention;
  - consistency over repeated identical questions.

## Held-out evaluation: planner-heldout-v1 (2026-12-10)

- **Set:** 30 cases authored by the user from the authoring pack only, with
  no v1 questions, labels or results (`evaluation/planner-heldout/v1/SPEC.md`).
- **Encoding:** `cases.json` holds each case's expected interpretation in
  contract terms. One premise was corrected: in H13 the user's Fabrikam team
  is Data Platform; "logistics data" was the Contoso team.
- **Runs:** three identical runs on the frozen implementation: `qwen3.5:9b`
  (digest `56671c2a…`), instructions mq-2, constrained decoding, production
  sampling.
- **Reproduce:** `run.ts --questions` (first pass, then the real classifier,
  then the engine parser, guided search and routing), then
  `evaluation/heldout-score.ts`.
- **Full report:** `evaluation/planner-heldout/v1/runs/2026-12-10-qwen3.5-9b-mq-2-x3.json`.

### Interpretation (scored against expected fields; retrieval never changes it)

| dimension | score | applicable (case × run) |
|---|---|---|
| memory intent (fromMemory) | 1.00 | 90 |
| entity resolution | 0.93 | 84 |
| predicate / relationship meaning | 0.47 | 90 |
| **subject-object direction** | **0.04** | 82 |
| temporal view: all cases / the 8 time cases | 0.81 / **0.38** | 90 / 24 |
| temporal precision: all cases / the 8 time cases | 0.87 / 0.58 | 90 / 24 |
| proposed status | 0.99 | 90 |
| abstention where required | 0.88 | 48 |

- **Fully correct cases:** none in every run; 5 of 30 in at least one run.
- **Critical failures:** 48 across 90 case-runs.

| critical failure | count |
|---|---|
| reversed direction, mostly the user put on the object side | 16 |
| unsupported predicate chosen to fill the schema (e.g. `allergic_to` for "Am I vegan?", `has_anniversary` for "Is Biscuit my dog?") | 16 |
| asOf / knownAt confused | 8 |
| a time constraint invented on a current question | 3 |
| a superseded fact reaching the prompt as evidence (from invented or wrong time views) | 3 |
| a person's marriage assigned to the user (H01) | 1 |
| cross-user leakage | **0** |

**Direction is the dominant failure.** Of the 79 direction failures:
- 31 put the user on the object side: "Where was I living…" became
  `lives_in(?, user)`, and "Who is my current manager?" became
  `reports_to(?, user)`;
- 33 gave no predicate;
- 15 left both sides open.

The mq-2 instructions' only direction example is "who coaches me → object
user". The model appears to generalise "me" to object regardless of the
verb. This is an observation, not a fix: tuning on this set is not allowed.

**Time (the 8 time cases):**
- the view was right on 9 of 24 runs;
- "what had Amy recorded by June 1" (H19) was right in all three runs;
- "who was **actually** my manager on September 5" (H21) was never `asOf`;
- whenever a date was given, its precision matched the question.

### Repeatability (3 runs)

| agreement | |
|---|---|
| exact interpretation | 10% |
| fromMemory | 100% |
| entities | 90% |
| predicates with direction / predicates only | 10% / 13% |
| time view / view with date | 73% / 70% |
| includeProposed | 97% |
| abstention outcome | 90% |
| whole score vector | 23% |
| route | 53% |
| final prompt items | 90% |

### Retrieval (separate)

- **Expected facts reached the prompt:** 34 of 84.
- **Forbidden facts in the prompt:** 9, with 0 cross-user.
  - 6 came from the first pass, plain v2 with no interpretation, on the quick
    path: H08 ("Who does Project Lumen sponsor?") got "Morgan Lee sponsors
    Project Lumen", and H09 ("Who reports to me?") got "the user reports to
    Morgan Lee". Plain v2 matches the reversed fact on its words. This is an
    existing retrieval behaviour, independent of interpretation.
  - 3 came from wrong time views (H18, H24).
- **Routes:** 62 quick, 24 agent (classifier), 4 agent (guided).

### Not attributable to the model

- **Engine: an exact name is ambiguous when it's part of a longer name.** For
  `eval-u1`, "Fabrikam" isn't offered (H13), because the store also holds
  "Fabrikam Riverton office" and the resolver treats a name contained in
  another as ambiguous, even when it is exactly one entity's whole name.
  Frozen and reported, not changed.
- **Contract: the two-hop case can't be expressed.** H05, "my sister" →
  Jamie Rivera → works_at, needs a chain. Relations are independent hints and
  Jamie isn't named in the message. Its entity and direction are scored N/A.
- **Fixture: partial person names aren't offered.** H16's "Jamie" isn't
  offered because the v1 fixture types every entity "thing". Its entity is
  scored N/A.

### Reading

- **This model, prompt and contract don't interpret memory questions well
  enough to enable.**
  - Direction, the property grounding relies on, is almost never right.
  - The model fills required slots with plausible but wrong predicates rather
    than abstaining.
  - The asOf/knownAt distinction is unreliable even with explicit wording
    ("actually", "believe").
- **The safeguards held.** There was no cross-user leakage. Every refused or
  ungrounded part was reported. Wrong interpretations mostly made retrieval
  return nothing extra rather than wrong evidence.
- **The first pass is fallible too.** Its wrong-direction lexical matches
  (H08, H09) reach the prompt without any interpretation, on the quick path.
- **Status unchanged:**
  - both flags stay off; WP5 acceptance is still not met;
  - no tuning against this set; if anything changes, the next measurement
    needs a new held-out version.

## Decision (2026-12-10)

- **Disabled by default.** PR #131 is kept as an **experimental capability,
  disabled**. Both flags stay off, and it is not production-ready.
- **What it established:** the interpretation approach (this model, prompt and
  contract) fails its acceptance test. It also isolated a separate retrieval
  weakness: plain v2 returns wrong-direction facts on lexical match (H08, H09).
- **No more prompt work on mq-2.** No model, sampling or extra-call changes
  either. WP5 acceptance remains open.
- **Next engineering effort:** retrieval directionality, measured on the
  existing gates. Any later interpretation change needs a new held-out version.
