# WP5b R3: deterministic temporal retrieval (design for review)

Status: **design only; reviewed 2026-12-15 (decisions recorded in §12, reconciled throughout).** No implementation is authorized. No production code, schema change, migration or
retrieval-mode change is made or implied by this document. Branch
`memory-wp5b-r3-temporal-design`, from main at the R2 record. User isolation
(WP5, live since 2026-12-15) and the v1 acceptance floors are unchanged.

**Principle (user, 2026-12-15).** Temporal handling is deterministic at the
data and query layer. A model may help *formulate* a question. It never
decides which historical facts were true during a period.

## 1. The problem and where we start

"Where did I live in June 2025?" must retrieve the facts valid during June
2025 without the timeframe being supplied separately. Today it can't:

| what exists | limitation |
|---|---|
| `View = current \| asOf(at) \| knownAt(at)` (`retrieval/evidence.ts`) | **A single instant.** The benchmark's oracle turns "March 2025" into `asOf 2025-03-15` and "spring 2025" into `2025-04-15`. "True at any time in March" can't be expressed |
| The view is supplied by the caller (the benchmark oracle). Production has no parser. #131's model-based interpretation got the time view right 38% of the time | **Nothing derives the constraint from the question** |
| `memory_relations.valid_from`, `valid_until` (`TIMESTAMPTZ`), `accepted_at`, `closed_at` | **Precision isn't stored.** "Moved in June 2025" and "moved on 1 June 2025" look the same. In the fixture, Oakdale is valid until `2025-05-31` and Riverton from `2025-06-01`. Read as an exclusive instant, May 31 belongs to neither, which is exactly held-out H17's question |
| `memory_entries.created_at` only | **Turns have no valid time.** When a turn was said is known; when its content was true is not |
| Timezone: `America/Los_Angeles` hard-coded in two agent-service modules; context uses UTC | **No single user timezone** for "last month" or for month boundaries |
| Production relation store: 0 relations (populated by WP7's confirmed entry) | **Live effect waits for WP7.** The design can be built and measured on the fixture before then |

## 2. Temporal data semantics

### 2.1 Two time axes, never mixed

| axis | meaning | relation columns | turn columns |
|---|---|---|---|
| **Valid time** | when the fact was true in the world | `[valid_from, valid_until)` | none: a turn's content has no valid time |
| **Known time** (transaction time) | when Amy held the fact as accepted | `[accepted_at, closed_at)` | `created_at`, when it was said |

### 2.2 Status on each axis

| status / history | valid time | known time |
|---|---|---|
| `active` | was true over its interval | believed from `accepted_at` |
| `superseded` (it changed: moved house, new manager) | was true over its closed interval | believed until `closed_at` |
| corrected / `rejected` after acceptance (it was **wrong**) | **never true**: excluded from valid-time answers | **was believed** over `[accepted_at, closed_at)`, so it is the right answer to "what did you have on file then?" (benchmark q-tmp-06) |
| `proposed` (never confirmed) | excluded | excluded: never accepted |

### 2.3 Precision (proposed for WP7; no schema change now)

Each endpoint carries **how precisely it was stated**, **independently of the
other endpoint** (review decision 1): `day | month | quarter | season | year
| unknown`. Proposed columns: `valid_from_precision`, `valid_until_precision`.
"From March 2025 until 3 June 2026" stores `month` and `day`. Neither
boundary's precision is copied to, or derived from, the other. Known-time
boundaries (`accepted_at`, `closed_at`, `created_at`) are system timestamps
and therefore exact.
**Stored endpoints are always period-aligned. A day is never invented.**

- "Moved to Riverton in June 2025" → `valid_from = 2025-06-01`, precision
  `month`. The fact starts *somewhere in* June.
- "Lived in Oakdale until 31 May 2025" → an end at **day** precision is
  **inclusive of that day**, stored as the exclusive instant `2025-06-01`,
  precision `day`. This closes the H17 gap: the user's "until May 31" means
  through May 31.

**Convention: every stored interval is half-open `[from, until)`.** An
inclusive end the user states at day, month or year precision is stored as
the start of the next period.

### 2.4 Unknown and open endpoints

| endpoint | stored as | read as |
|---|---|---|
| no start stated | `valid_from NULL` | **"known since `accepted_at`"**: asserted only from when it was recorded (the existing conservative rule in `visibleIn`). Never "forever": "Where did I live in 2019?" must not be answered by a fact first heard of in 2024 |
| no end, `active` | `valid_until NULL` | true until now |
| no end, `superseded` | not allowed: the schema already requires `valid_until` | — |
| **time-invariant predicate** (e.g. `born_on`, `has_name` at birth) | the predicate registry (WP7, P2) marks it `timeInvariant` | **valid at every time**, so the known-since rule doesn't apply. Without the flag, the conservative rule holds and the answer abstains ("known since …"). Part of **WP7's design contract** (review decision 1): set per predicate in the reviewed registry, **never inferred automatically**. Its inclusion authorizes no implementation |

**Corrections.** A correction says the old value was *wrong*, not that it
changed. The replacement covers the same valid period the wrong value
claimed (its `valid_from`/`valid_until`, if any). It is not known only from
the moment of correction.

### 2.5 Timezone

- Calendar periods ("June 2025", "yesterday") are resolved in **the user's
  timezone**, from one setting.
- Today that is `America/Los_Angeles`, duplicated in `system_prompt.py` and
  `growth_background.py`. The design requires a single source. Moving that
  setting is a small separate change, not part of R3.
- Instants are stored in UTC.

## 3. The query constraint

The parser emits **zero or more** constraints, never a guess:

```ts
type TimeConstraint = {
  axis: "valid" | "known";
  interval: { start: string; end: string };   // half-open, UTC instants, period-aligned
  // Independent precision per boundary (review decision 1): "from March 2025
  // to June 3, 2025" has a month-precision start and a day-precision end.
  // An open boundary (since / before) is "open".
  startPrecision: "day" | "month" | "quarter" | "season" | "year" | "open";
  endPrecision: "day" | "month" | "quarter" | "season" | "year" | "open";
  relation: "overlaps" | "at" | "throughout" | "recordedDuring";
  span: string;                                // the exact text that produced it, for audit
};
type TimeParse =
  | { status: "none" }                                    // no time expression: today's behaviour, unchanged
  | { status: "ok"; constraints: TimeConstraint[] }
  | { status: "ambiguous"; span: string; candidates: TimeConstraint[]; reason: string }
  | { status: "conflict"; spans: string[]; reason: string }
  | { status: "unsupported"; span: string; reason: string };
```

| relation | meaning | example |
|---|---|---|
| `overlaps` (**the default for a period**) | the fact was true at **any** point in the period | "Where did I live in June 2025?" |
| `at` (day precision) | true on that day | "Where was I living on May 31, 2025?" |
| `throughout` | true for the **whole** period (explicit wording only: "all of", "the whole of") | "Did I live in Riverton for all of 2025?" |
| `recordedDuring` (known axis) | **recorded** during the period, whenever it was true | "What did I tell you in June 2025?" |

**Overlap vs recorded-during (requirement 5) are different questions on
different axes:**
- "Where did I live in June 2025?" is `valid` + `overlaps`. It returns
  Riverton, even though Riverton was recorded on June 3.
- "What did I tell you about my home in June 2025?" is `known` +
  `recordedDuring`. It returns what was recorded in June, whenever it was
  true.

## 4. The deterministic normalizer

**Where it lives.** A pure function in memory-engine (the owner of
retrieval), so every caller gets the same behaviour. Its inputs are
`(questionText, referenceTime, userTimezone)`. It has no database access and
no model.

**Explicit reference timestamps** (review decision 2):
- `referenceTime` is always passed in explicitly: the turn's timestamp in
  production, a pinned value in tests and benchmarks. The function never
  reads the system clock.
- Relative expressions ("last month", "yesterday") resolve against it alone.
- `/search` returns the parse together with the `referenceTime` and timezone
  it used, and both are logged. The reply can say "in June 2025", and the
  same input always reproduces the same constraint.

**Scope.** It is a **closed grammar**: a fixed set of time forms, each with a
unit test. Anything outside the set is `unsupported`, never approximated. It
does not try to understand the rest of the sentence.

### 4.1 Forms supported

| form | example | constraint (valid, overlaps unless stated) |
|---|---|---|
| full date | "June 3, 2025", "3 June 2025", "2025-06-03" | `at` [2025-06-03, 2025-06-04) |
| month + year | "June 2025", "in 06/2025" | [2025-06-01, 2025-07-01) |
| year | "in 2025" | [2025-01-01, 2026-01-01) |
| quarter | "Q2 2025" | [2025-04-01, 2025-07-01) |
| season + year | "summer 2025" | meteorological, northern hemisphere: [2025-06-01, 2025-09-01). Winter Y = [Y-12-01, (Y+1)-03-01). A documented convention, applied from the user setting |
| explicit range | "between March and June 2025", "from 2024 to 2025" | [2025-03-01, 2025-07-01), [2024-01-01, 2026-01-01). **Ends inclusive at their precision** |
| open range | "since May 2025", "before 2025", "until March 2025" | [2025-05-01, now) · [−∞, 2025-01-01) · [−∞, 2025-04-01) |
| relative, fixed unit | "yesterday", "last month", "last year", "this year", "two years ago" | resolved against `now` in the user's timezone, to the whole unit |
| relative season or month | "last summer", "last March" | **the most recent fully completed** summer or March before `now` (documented). In March 2026, "last March" = March 2025 |
| known-axis phrases (closed list) | "what did you have on file …", "what did you think/believe …", "what had you recorded …", "as of X, what was recorded", "what did I tell you …" | the same interval, `axis: known`. "Tell you / recorded" gives `recordedDuring`; "on file / believed" gives `overlaps` on known time |

### 4.2 Ambiguity and conflict (requirement 4): never a silent guess

| input | result | what Amy does |
|---|---|---|
| "in March" (no year) | `ambiguous`; candidates: the most recent past March and the current/coming one | asks "March 2026 or March 2025?". **No year is guessed** |
| "on the 5th" (no month) | `ambiguous` | asks |
| "03/04/2025" | `ambiguous`: 3 April or 4 March | asks (ISO `2025-04-03` is unambiguous) |
| "early 2025", "around June", "a while ago", "recently" | `unsupported` (vague) | says it can't pin the time and asks for a month or year. Widening "early 2025" to all of 2025 was considered and rejected: it changes the question without the user seeing |
| "in June 2024 last year" (now 2026) | `conflict`: the two references disagree | asks which |
| "in 2024 and 2025" | `ok`: two constraints, results grouped and labelled per period | — |
| "next June" (future) | `ok` on valid time, for scheduled facts (e.g. launch dates). No inference beyond stored facts | — |
| none | `none`: retrieval is **byte-for-byte unchanged** from today | — |

**When the parse isn't `ok`, no temporal filter is applied and no answer is
asserted from time-sensitive facts.** The reply asks for clarification.

### 4.3 Where a model may help (and may not)

The model may help formulate a question. For example, if the user writes
"where was I when we got the dog?", Amy may ask "do you mean around March
2024?". It never supplies a constraint. **The normalizer parses only the
user's or the confirmed text.** A structured caller (a UI date picker, an
API client, the benchmark oracle) may pass a `TimeConstraint` directly; that
is not interpretation.

## 5. Database-side filtering (requirement 3)

Constraints become SQL predicates **inside the user-scoped query**. They are
ANDed with `user_id = $user` (migration 40), never applied as a
post-filter or by reranking. Interval `[S, E)`:

| axis / relation | relations predicate | turns |
|---|---|---|
| valid · overlaps | `status IN ('active','superseded') AND COALESCE(valid_from, accepted_at) < E AND (valid_until IS NULL OR valid_until > S)` | **excluded as answers** (no valid time); may appear only as labelled evidence of when something was said |
| valid · at (day) | the same with `[S, E)` = that day | same |
| valid · throughout | `COALESCE(valid_from, accepted_at) <= S AND (valid_until IS NULL OR valid_until >= E)` | same |
| known · overlaps | `accepted_at IS NOT NULL AND accepted_at < E AND (closed_at IS NULL OR closed_at > S)` (includes later-corrected facts, §2.2) | `created_at < E` |
| known · recordedDuring | `accepted_at >= S AND accepted_at < E` | `created_at >= S AND created_at < E` |

**Precision at the boundary.** With the proposed precision columns, a stored
endpoint at month precision is a *range of possible instants*. Each fact
gets one of three results:
- `definite`: the fact overlaps under every reading;
- `possible`: it overlaps under some readings, e.g. "from June 2025"
  (month precision) against "on June 15, 2025";
- excluded.

`possible` items are returned **with that label**. They are never presented
as certain, and never silently dropped. Until the columns exist, stored
endpoints are treated as day precision.

**Safeguards for `possible` matches** (review decision 3):
- **The uncertainty survives every hop.**
  - The engine marks each item `certainty: "definite" | "possible"`, with
    the stored boundary and its precision.
  - agent-service renders a possible item with its uncertainty in the text,
    e.g. "Recorded as starting in June 2025 (day unknown): …". The label
    can't be stripped by formatting.
- **It is never presented as an established fact.** A reply may say "it may
  have been Riverton by then; I only know you moved in June". It may not say
  "you lived in Riverton on June 15".
- **It never satisfies a definite claim on its own.** A `throughout` check,
  or a yes/no question, that rests only on possible items answers
  "uncertain", not yes or no.
- **It doesn't count as a definite answer in scoring.** The benchmark scores
  possible items separately, so they can't inflate recall.
- **It is enforced by an answer-level hard gate** (§8, T7), measured with
  the existing blind answer harness.

**Ordering within a period** (several facts overlap, e.g. a mid-month move):
all are returned, ordered by valid start, each with its interval. The answer
shows both ("Oakdale until 31 May, then Riverton from 1 June"). Nothing
picks one.

**No fact overlaps → abstain with a reason**, chosen deterministically from
the data:
- "nothing recorded for that period";
- or "your earliest record of this is from …";
- or "there's a gap between X and Y".

The fixture's manager gap (Dana until 2025-08-29, Morgan from 2025-09-02) is
the test.

**Isolation.** The normalizer has no data access. Every predicate is in the
same user-scoped SQL that WP5 made mandatory. The isolation test suite runs
unchanged, and gains temporal variants (§7.6).

## 6. Alternatives considered and rejected

| alternative | why rejected |
|---|---|
| Model interpretation of time (Planner / #131) | measured: time view right 38% of the time on held-out; the user's principle forbids it |
| Model reranking by "temporal relevance" | the model decides truth; not deterministic; can't be audited |
| Collapsing a period to one instant (today's oracle) | "March 2025" → 15 March misses facts true only on 1–14 March; ignores mid-period changes |
| Guessing the year for "in March" (most recent) | a silent guess, explicitly ruled out; a wrong year gives a confidently wrong answer |
| Widening vague expressions ("early 2025" → 2025) | changes the question without the user seeing; asked instead |
| Using a turn's `created_at` as its valid time | conflates the axes: "I lived in Oakdale" said in 2026 is not a 2026 fact |
| Inventing days for month or year statements | fabricates precision, and so fabricates boundaries; §2.3 stores the precision |
| Embedding or lexical similarity to dates | time is a constraint, not a similarity signal |
| An off-the-shelf NL date parser (chrono-style) | broad and lenient by design: it guesses years, accepts "around June", and parses "may" the verb as a month. A closed grammar with an explicit `unsupported` result is the opposite contract. Such a library could sit *inside* a supported form if it is pinned and tested, but not as the decision-maker |
| Filtering only in the answer prompt ("only use facts valid in June") | relies on the model reading intervals, and puts out-of-window facts in front of it |

## 7. Evaluation

### 7.1 Parser table (unit, frozen before implementation)

Each row: input, `now`, timezone → the exact expected `TimeParse`.
**Required coverage:**

| group | minimum | examples |
|---|---|---|
| explicit dates (formats, leap day, invalid "Feb 30") | 10 | "Feb 29, 2024" ok; "Feb 30, 2025" → `unsupported` |
| months, years, quarters, seasons | 10 | "winter 2025" crosses the year |
| ranges, closed and open | 8 | "between March and June 2025"; "since May" → `ambiguous` (no year) |
| mixed-precision ranges (independent boundary precision) | 4 | "from March 2025 to June 3, 2025" → start `month`, end `day` |
| reference-time pinning | 4 | the same relative input at two `referenceTime` values gives two different, exact intervals |
| relative | 10 | "last March" on 2026-03-10 → March 2025; "yesterday" at 23:30 Pacific on 31 Dec |
| known-axis phrases | 6 | "what did you have on file in June 2025" |
| ambiguous | 8 | "in March"; "03/04/2025"; "on the 5th" |
| vague / unsupported | 6 | "early 2025", "a while ago", "around June" |
| conflict | 4 | "in June 2024 last year" |
| none (no time) | 6 | "Where do I live?" → `none` |
| traps | 6 | "May I ask…", "I march on Fridays", "Project June", "2025 Main St" → `none` |

### 7.2 Retrieval cases (fixture, placeholder world)

Built on facts already in corpus v1: Oakdale (valid until 2025-05-31,
superseded), Riverton (from 2025-06-01), manager Dana (until 2025-08-29),
Morgan (from 2025-09-02), birthday May 4 (corrected) → May 14.

| category | case | expected |
|---|---|---|
| **positive** | "Where did I live in June 2025?" | Riverton (definite) |
| positive | "Who was my manager in October 2025?" | Morgan |
| **negative** | "Where did I live in 2019?" | abstain: the earliest record is from 2024-11 |
| negative | "What was the Lumen launch date in 2024?" | abstain (Lumen first appears 2025-10) |
| **boundary** | "Where was I living on May 31, 2025?" | Oakdale (inclusive end, §2.3) |
| boundary | "Where was I living on June 1, 2025?" | Riverton only |
| boundary | "Who was my manager on August 31, 2025?" | abstain: gap between 2025-08-29 and 2025-09-02 |
| **overlapping** | "Where did I live between May and June 2025?" | Oakdale then Riverton, both, ordered |
| overlapping | "Who were my managers in 2025?" | Dana, then Morgan |
| overlapping, `throughout` | "Did I live in Riverton for all of 2025?" | no: from 2025-06-01 only |
| **conflicting** | "Where did I live in June 2024 last year?" (now 2026-05-13) | `conflict` → clarification; no facts asserted |
| conflicting (data) | "What was my birthday in June 2025?" (valid axis) | May 14 if `born_on` is registered `timeInvariant` (the corrected value; the wrong May 4 was never true). Without the flag: abstain with "known since 2025-10-06", and **never** May 4 |
| known-axis counterpart | "Back in June 2025, what did you have on file as my birthday?" | May 4 (believed then) |
| **incomplete date** | "Where did I live in June?" | `ambiguous` → asks which year |
| incomplete date | "Who was my manager on the 5th?" | `ambiguous` |
| incomplete / vague | "Where did I live early last year?" | `unsupported` → asks |
| recorded-during vs overlap | "What did I tell you about where I live in June 2025?" | the Riverton turn and fact recorded 2025-06-03; **not** Oakdale |
| isolation × time | eval-u2 asks "Where did I live in June 2025?" | only eval-u2's facts; 0 eval-u1 items |
| no time (control) | every non-temporal v1 query | byte-for-byte identical to today's result |

**Independence.**
- These cases are written from the design, before any implementation.
- Held-out H17–H23 were seen during #131, so they are **regression** checks
  only.
- **Final acceptance uses R4's frozen held-out retrieval set.** You author it
  after the parser grammar is frozen, with its own temporal cases.

### 7.3 Benchmark

The existing temporal category runs **without the oracle**: the constraint
comes from the question text. It is compared with the oracle run, and
recorded as a new corpus version if any label needs the interval semantics
(e.g. q-tmp-01's point `2025-03-15` becomes March 2025 overlap). Labels are
not changed to fit results; any label change is reviewed separately first.

## 8. Acceptance criteria (approved with additions, 2026-12-15; see §12)

**Baseline (preserved, not new):** the WP5 v1 acceptance floors, the
zero-tolerance regression gate, and user isolation are unchanged by R3.

**Temporal-specific hard gates (any failure blocks), T1–T7:**
1. **T1, parser exactness and reproducibility.** 100% of the frozen parser
   table matches exactly, each row with a pinned `referenceTime` and
   timezone. The table includes ranges whose two boundaries have different
   precision. It is deterministic, so any miss is a bug.
2. **T2, no silent guesses.** Every `ambiguous`, `unsupported` and `conflict`
   row yields no constraint and no asserted time-sensitive fact (0
   tolerance).
3. **T3, out-of-window = 0.** No `out_of_window` forbidden hit on any
   temporal case, with or without the oracle.
4. **T4, isolation = 0.** Including the temporal isolation variants.
5. **T5, no-time questions unchanged.** Byte-for-byte identical results for
   every query whose parse is `none`.
6. **T6, corrected facts never valid.** No corrected or rejected fact is
   returned for a valid-time question. Known-time questions return it when
   it was believed then.
7. **T7, possible is never established** (review decision 3).
   - In the engine output, every boundary-uncertain item carries
     `certainty: "possible"`.
   - In replies, measured with the blind answer harness over 3 runs: 0
     replies state a possible match as an established fact, and 0 yes/no or
     `throughout` answers rest on possible items alone.

**Measured gates:**
- Temporal-category gated recall **without the oracle** ≥ the oracle run's
  recall on the same corpus. The parser must be at least as good as being
  handed the date.
- On §7.2's cases, every expected outcome is met: specific items, abstention
  reason, or clarification status.
- **Final acceptance**, on R4's held-out set: the temporal floor *and* the
  no-worse-than-legacy gate (decided 2026-12-15).

## 9. Dependencies and sequencing

| step | needs | can start |
|---|---|---|
| Freeze the parser grammar and table (§4, §7.1) | your review of this design | after approval |
| Normalizer + SQL predicates + three-valued boundary handling, evaluated on the fixture | the grammar frozen | after the freeze; evaluation only, flag off |
| Precision columns + inclusive-end storage rule | **schema change, WP7** (confirmed entry is where dates and precision are captured) | with WP7 |
| Single user-timezone setting | a small separate change | any time, separately approved |
| Live effect | WP7 populating the relation store | after WP7 |
| Final acceptance | R4 held-out set | per the WP5b order |

## 10. Out of scope

- Changes to the answer prompt beyond carrying the parse and item intervals.
- Durations and arithmetic ("how long did I live in Oakdale?") can be added
  later as deterministic functions over the same intervals.
- Recurring events ("every Tuesday") and scheduling.
- Non-Gregorian calendars; southern-hemisphere seasons beyond the setting.
- Anything model-based (§4.3).

## 11. Decisions requested (resolved: see §12)

All four were decided on 2026-12-15. The text above has been reconciled
with those decisions.

## 12. Design review record (2026-12-15)

| # | topic | decision | reconciled in |
|---|---|---|---|
| 1 | time semantics | **Approved with clarification.** Precision is independent per boundary. `timeInvariant` is in WP7's design contract, with no automatic inference and no implementation authorization | §2.3 (per-boundary precision; known-time boundaries exact), §2.4 (`timeInvariant` row), §3 (`startPrecision`/`endPrecision`) |
| 2 | grammar | **Approved**: bounded grammar, explicit reference timestamps, ask-don't-guess | §4 (`referenceTime` is always explicit and never the system clock; returned and logged), §7.1 (reference-time pinning rows) |
| 3 | possible matches | **Approved with safeguards**: preserve the uncertainty; never present a possible match as an established fact | §5 (safeguards list), §8 T7 |
| 4 | acceptance criteria | **Approved with additions**: preserve the WP5 floors and add seven temporal-specific requirements | §8: baseline preserved + T1–T7 |

**Open: confirm decision 4's mapping.** The review referred to "the seven
temporal-specific requirements above", but the requirements themselves
weren't in the review text. The reviewer also noted they hadn't seen §11's
exact text. §8 has been reconciled on this reading:
- T1–T6 are the six temporal hard gates from the original §8.
- T7 is the possible-match gate from decision 3.
- The seventh original gate ("floors unchanged") is moved to the preserved
  baseline, since it isn't temporal-specific.

If a different seven were meant, §8 is the only section to change.

**Scope after review:**
- R3 stays **design-only**.
- No production code, schema change, migration or retrieval-mode change is
  authorized.
- Precision columns and `timeInvariant` belong to WP7's design contract, and
  are implemented only if WP7 is approved.
- The next step is the author's reconciliation (this revision) and your
  confirmation of the open item. Freezing the parser table (§7.1) comes after
  that.
