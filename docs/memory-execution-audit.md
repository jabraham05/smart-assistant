# Memory programme: execution audit and backlog (2026-12-15)

Repository-backed: every status below was checked against origin/main
(c58584dc), GitHub PRs #124–#136, the code, and the live system (read-only
queries). Nothing was changed to produce it.

**Quality rules for everything below (user, 2026-12-15):**
- **Parallelize only independent work.**
- **Dependencies are real.** R1 is never evaluated against fabricated
  production data.
- **No moving acceptance criteria.** The WP5 floors, the temporal gates
  T1–T7, isolation and non-regression are mandatory.
- **Separate checkpoints:** implementation → automated tests → staging →
  live.
- **No scope creep:** no Graphiti revival, no retrieval redesign, no
  automatic relation writes, no unrelated reliability changes.

## 1. Work package status

| WP | scope | code | merged | deployed live | verified live | remaining |
|---|---|---|---|---|---|---|
| WP0 | architecture audit | `docs/memory-architecture-audit.md` | #124 | n/a | n/a | — |
| WP1 | relations schema (migration 37) | `postgres/init/37-…` | #124 | yes (2026-12-08) | yes | — |
| WP2 | write API, audit log, outbox (migration 38) | `memory-engine/src/memory/` | #125 | yes (2026-12-08) | yes: 18/18 controlled probe | **no caller** |
| WP3 | resolution, corrections, versions, merge (migration 39) | same | #126 | yes (2026-12-09) | yes (re-checked 2026-12-15: 401/403 gates) | merge needs a chat-ui token (not configured) |
| WP4 | transactional checklist | in WP2/WP3 | — | — | — | **closed** 2026-12-09 |
| — | single-valued predicate policy | memory-engine | #127 | in the running image (built 2026-12-10 from main) | not separately | — |
| — | evaluation corpus v1 + harness | `evaluation/`, `memory-engine/evaluation/` | #128 | n/a | n/a | — |
| WP5 | user isolation (migration 40) | retrieval scoping | #129 | yes (**2026-12-15**; search was failing closed until then) | yes (2026-12-15) | **closed** |
| WP5b | retrieval quality R1–R5 | records: #134 (merged), #136 (R2, draft) | — | no | — | R2 done (not adopted); R3 design approved; R1, R4, final evaluation open |
| WP6 | Obsidian exporter | **none** | — | — | — | **not started** |
| WP7 | callers onto the write API | **none**; readiness and W0 docs only | — | — | — | **not started; not approved** (confirmed entry only) |
| WP8 | chat-ui graph view re-pointed off Graphiti | none | — | — | — | not started |
| WP9 | Graphiti retirement | none | — | Graphiti + FalkorDB **running** | — | not started (back up the 354-node graph first) |
| WP10 | review of `proposed` relations (accept/reject) | engine side done in WP3 | — | — | — | UI not started. **Overlaps WP7's confirmation step (§3, D4)** |
| WP11 | temporal | basic asOf/knownAt in WP3 | — | — | — | superseded by the R3 design |

**Live snapshot (read-only, 2026-12-15):**
- research: 0 relations, 0 write-log rows, 0 outbox rows. 20 `entities`,
  all free text from the classifier via knowledge-engine
  (fact 6, preference 11, decision 2, learning 1).
- memory: 190 `memory_entries` across 8 users, all `test*`.
- memory-engine: `MEMORY_ACTING_USERS` empty, `MEMORY_RETRIEVAL_MODE` unset
  (legacy).
- The whole stack was recreated at 20:21 UTC on 2026-12-15 from the main
  checkout's compose file. memory-engine's image is still the 2026-12-10
  build.
- graphiti-service and falkordb up. The "354-node graph" figure is from the
  WP0 audit and wasn't re-counted.

## 2. Findings that affect sequencing

1. **The plan of record isn't in the repo.** The original WP0–WP11 plan
   exists only in session transcripts, so WP6, WP8, WP9 and WP10 have no
   written scope to build or review against. → D3.
2. **Chat identity is unsettled, which blocks WP7.**
   - chat-ui sends a browser-selected ID from a build-time list, defaulting
     to `"test"`, which is never stored. The UI is password-gated, but the
     ID is client-chosen.
   - iOS hard-codes `"admin"`.
   - Live memory has 0 rows for any non-test user.
   - Writes for a user need that user on `MEMORY_ACTING_USERS`, so the
     canonical ID has to be decided. → D1.
3. **There is no staging environment.** "Staging verification" has no
   target. Today there is the live stack, plus throwaway containers that only
   the benchmark uses. → D2.
4. **WP7's confirmation step overlaps WP10.** Confirmed entry means the user
   accepts or declines a suggested relation, which is WP10's review action
   in chat form. They need one design, not two. → D4.
5. **WP6 can't show real data before WP7.** The outbox is empty and only
   WP2–WP3 writes feed it. WP6 can be built and verified against fixture
   data, but its live output stays empty until WP7. That doesn't make it a
   real dependency: build in parallel, verify live after WP7.
6. **Deploy hygiene.**
   - Every live service is built from the main checkout's compose file. That
     checkout's HEAD is origin/main (c58584dc).
   - Migration 40 shipped a day after its code. Every deploy checkpoint below
     includes "migration and service together; verify service logs".
   - The main checkout's uncommitted work wasn't inspected (not visible from
     this worktree) and must be clean or reconciled before any deploy from it.

## 3. Decisions needed before implementation (no code)

| id | decision | blocks | recommendation |
|---|---|---|---|
| **D1** | Canonical user identity: which ID is the real user (`admin`, as iOS sends?). Is the password-gated chat-ui session trusted to assert it? Does chat-ui's default stay `test`? | WP7 live, and `MEMORY_ACTING_USERS` | one canonical ID, set on both clients; `MEMORY_ACTING_USERS` = that ID only |
| **D2** | What staging means | every staging checkpoint | a separate compose project (`-p amy-staging`) on other ports, with its own throwaway Postgres seeded from the fixture corpus, never live data. Torn down after verification |
| **D3** | Put the plan of record in the repo: restate WP6–WP11 scope for review | WP6, WP8–WP10 | one short doc; the transcript is the source, and you approve the text |
| **D4** | WP7 confirmation vs the WP10 review queue | WP7 design | WP7 builds the confirmation step (chat-first, one suggestion at a time); WP10 becomes the web list over the same `proposed` state. One state machine (WP3's) |

**Decided 2026-12-15 (user):**
- **D1:** approved with a correction: a configured, immutable **owner ID**,
  not `admin`. The backend resolves it; clients can't choose it.
- **D2:** approved with stated isolation requirements.
- **D3:** approved: `docs/memory-programme-scope.md`.
- **D4:** approved: one workflow, one state machine.

- **D5:** approved: pending suggestions are stored as WP3 `proposed` rows,
  never treated as facts. Expiry is `proposed → rejected` (timeout). The
  post-W0 wording is superseded in that one respect.
- **Scope doc:** approved with required changes, applied in the same PR.
- **Authorized now:**
  - WP-STG implementation;
  - WP-ID's iOS authentication contract (ID-0) specification; WP-ID
    implementation after ID-0 is approved;
  - WP7 and WP6 design;
  - R3 evaluation-only preparation.

  No deployment and no production memory writes are authorized.

The full text is in the scope doc §1 and §4. D1 adds work package **WP-ID**, and D2
adds **WP-STG**; both are new items before Track A's live step.

## 4. Sequenced backlog

Each implementation item passes four checkpoints in order: **I**
implementation, **T** automated tests, **S** staging verification, **L** live
verification. Each item needs its own approval to deploy.

### Gate 0: decisions (now)
D1, D2, D3, D4.

### Track A: WP7, confirmed entry (critical path)

| # | item | depends on | output |
|---|---|---|---|
| A1 | **WP7 scope doc.** Confirmed-entry flow: suggestion → explicit yes → proposal citing the `memory_entries` turn. Also: the P1-T4 replacement tests, suggestion frequency (cooldown convention), what happens to the 20 free-text entities, knowledge-engine `POST /entities` delegation | D1, D4 | doc for approval |
| A2 | **Predicate registry v1**: forward/inverse labels; `closedWorld` (default false); and in its design contract `timeInvariant` and per-boundary precision, not inferred | A1 | data + validation; **I/T** |
| A3 | **Confirmed-entry write path** in agent-service: confirmation UI turn → proposal with verified provenance. **No automatic writes** | A1, A2 | **I/T/S** |
| A4 | knowledge-engine `POST /entities` delegates to the write API (P1-T1) | A1 | **I/T/S** |
| A5 | Live: set `MEMORY_ACTING_USERS` to the D1 ID, then deploy A2–A4. Verify writes, provenance and isolation | A2–A4 staged | **L** |

### Track B: WP6, exporter (parallel with A)

| # | item | depends on | output |
|---|---|---|---|
| B1 | **WP6 scope doc**: vault location (outside OneDrive), note layout, deterministic rendering from Postgres, outbox consumption, rebuild-from-scratch, read-only vault (edits come back only as corrections, later). Its provenance format includes confirmation provenance (A1) | D3 | doc for approval |
| B2 | Exporter implementation against the fixture corpus | B1 | **I** |
| B3 | Determinism tests: golden vault; rebuild equals incremental; idempotent replay of the outbox | B2 | **T** |
| B4 | Staging against the fixture data | B3, D2 | **S** |
| B5 | Live: deploy; verify against the real outbox once A5 is producing data | B4, A5 | **L** |

### Track C: WP5b, retrieval quality (design work proceeds; evaluation waits for real data)

| # | item | depends on | output |
|---|---|---|---|
| C1 | R3: freeze the parser table (§7.1, about 80 rows, pinned reference times) | R3 review (done) | design artifact |
| C2 | R3 implementation, **evaluation only, flag off**: normalizer + SQL predicates, measured on the fixture against T1–T7 | C1, your approval | **I/T** (no deploy) |
| C3 | Single user-timezone setting (needed by R3; currently duplicated) | your approval | small change; **I/T/S/L** |
| C4 | R1, Option 3: coverage (P3), your `closedWorld` flags (P4), a fresh acceptance set (P5), then build | **A5 live with real confirmed relations**; no fabricated production data | later |
| C5 | R4: you author the held-out retrieval set after C1 and C4's designs freeze | C1, C4 | later |
| C6 | Final evaluation against both gates, before any change to the live ranking | C2, C4, C5 | later |

### Track D: after A and B

| # | item | depends on |
|---|---|---|
| D-WP10 | web review list over the `proposed` state | A5, D4 |
| D-WP8 | chat-ui graph view off Graphiti, onto memory-engine reads | A5, B5 |
| D-WP9 | Graphiti retirement (backup first) | D-WP8 live |

## 5. What starts first

1. **Now, no code:** D1–D4, plus the scope docs A1 (WP7) and B1 (WP6). A1 and
   B1 can be written in parallel as soon as D1, D3 and D4 are answered.
2. **On approval of A1/B1:** A2 + B2 start in parallel. C1 (design) can run
   alongside at any time.
3. **Not before its dependency:**
   - C4/R1 (needs live confirmed relations);
   - D-WP8 and D-WP9;
   - any live checkpoint without its staging checkpoint.
