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
