# Memory programme scope: source of truth for the remaining work packages

Status: **approved with required changes** (D3, review of 2026-12-15). This
revision applies them (§1 D5, §0, WP-ID, WP7, the WP3 verification, WP10,
WP6). It is the reviewable source of truth for the remaining packages. **It
authorizes no deployment and no production memory writes** (§4). Where it and an older document disagree,
this one wins, once approved. The approved R3 design is included by
reference, not restated. The current state and backlog are in
`docs/memory-execution-audit.md`.

## 0. Rules for every package

- **No moving acceptance criteria.** The WP5 v1 floors, the temporal gates
  T1–T7, user isolation and the zero-tolerance regression gate are mandatory
  wherever retrieval is touched. A deliberate trade-off is a reviewed baseline
  re-lock, never loosened tolerance.
- **Checkpoints, in order, each separately approved:**
  - **I**: implementation, merged behind its flag, or inert;
  - **T**: automated tests in CI;
  - **S**: staging verification (WP-STG);
  - **L**: live verification.

  No live deployment without a passed S.
- **No scope creep:**
  - no Graphiti revival;
  - no retrieval redesign outside WP5b;
  - **proposed-only storage (D5):** nothing becomes an active relation
    without explicit, recorded user confirmation. Unconfirmed suggestions may
    be stored as `proposed` relations for review, but they are never treated
    as facts. Nothing is ever activated automatically;
  - no unrelated reliability changes;
  - `evidence_registry.py` untouched.
- **Data:**
  - committed fixtures use placeholders only;
  - no live personal data is copied to staging or to evaluation;
  - no live DB writes for evaluation.
- **Common definition of done:**
  - every acceptance test passes at its checkpoint;
  - docs updated in the same PR;
  - rollback stated and tested;
  - migrations are deployed with the service that needs them, and service logs
    are checked afterwards.

## 1. Decisions this scope implements (2026-12-15)

| id | decision |
|---|---|
| D1 | One immutable canonical **owner ID** for this installation (configured; the existing `admin` identity may be mapped to it). Both clients resolve to it through the backend's identity/session contract. Clients can't choose user IDs. `MEMORY_ACTING_USERS` holds only that ID. No real-user writes until both clients and the backend agree. Multi-user stays possible later |
| D2 | Staging is a separate Compose project: its own Postgres and volumes, test-fixture seed only, its own configuration and credentials, no access to production data or production write credentials, and a mandatory S checkpoint before L |
| D3 | This document |
| D4 | **One proposed-fact workflow:** one state machine (WP3's), one accept/reject decision. WP7 proposes and asks in chat; WP10 is a web view over the same proposals. Either can accept or reject. Acceptance goes through the same validated write path. Rejection, silence, timeout and ambiguity never create an active relation. Provenance and an audit record of who decided what are preserved. No duplicate approval system, no automatic writes |
| D5 | **Proposal storage:** a suggestion may be stored as a WP3 `proposed` relation. It is not an accepted memory; it is never returned or used as a fact. Only an explicit, recorded confirmation makes it `active`. Rejection, silence, timeout and ambiguity never do. Expiry is `proposed → rejected` (reason `timeout`) and never deletes the row or its provenance. Safeguards: an explicit expiry period set in WP7's scope; atomic, version-checked transitions (the first decision wins, the other gets 409); creating a proposal is distinct from confirming it. **This supersedes the post-W0 wording "nothing saved, active or otherwise" in that one respect only.** W0 stays failed, and no automatic activation is authorized |

## 2. Work packages

### WP-ID: canonical owner identity (new; prerequisite for any real-user write)

- **Purpose.** D1: one owner ID that the backend, not the client, decides.
- **Depends on:** **ID-0, the iOS authentication contract,** specified and
  approved before implementation starts.
- **ID-0 (to specify; recommendation for that review).**
  - iOS authenticates with a **per-device bearer token** issued by the
    backend after a one-time pairing. Pairing is approved from the
    password-protected chat-ui session.
  - The token is stored in the iOS Keychain, sent on every request, and
    stored server-side only as a hash. It is mapped to the owner ID,
    revocable per device, and has no client-supplied user field.
  - The contract defines issuance, rotation, revocation, failure behaviour
    (401, nothing reaches memory) and the tests.
- **Boundaries.**
  - A configured owner ID, plus a server-side mapping from authenticated
    credentials to it:
    - chat-ui: its existing password login session;
    - iOS: the ID-0 device credential.
  - agent-service ignores any `userId` a client sends for authorization, and
    derives it from the session.
  - The test identities stay available for evaluation only, behind a server
    flag.
  - Out of scope: accounts, sign-up, roles.
- **Data shape.** The ID is opaque (e.g. `owner-<uuid>`), not a role name.
  Existing `admin` rows (none in memory today) are mapped by a documented
  one-off.
- **Acceptance.**
  - ID-T1: a request claiming another `userId` is attributed to the session's
    owner, or refused, never to the claimed ID.
  - ID-T2: chat-ui and iOS both resolve to the same ID (integration test, then
    S).
  - ID-T3: an unauthenticated request can't reach memory.
  - ID-T4: `MEMORY_ACTING_USERS` equals exactly the owner ID; the
    configuration fails closed otherwise.
  - ID-T5: test identities can't be selected when the flag is off.
  - ID-T6: an iOS request with a missing, revoked or unknown device token
    gets 401 and touches no memory.
- **Done when** L shows both clients writing turns under the owner ID, with
  0 turns under client-chosen IDs.

### WP-STG: staging environment (new)

- **Purpose.** D2: a target for every S checkpoint.
- **Depends on:** none.
- **Boundaries.**
  - Compose project `amy-staging`, on separate ports, volumes and network.
  - Its own `.env.staging`, with credentials different from production.
  - Seeded only from the committed fixture corpus.
  - No mount of, or route to, production Postgres or credentials.
- **Acceptance.**
  - STG-T1: a scripted bring-up from an empty state reaches healthy.
  - STG-T2: a scripted check proves no production hostname, volume or
    credential appears in the staging configuration.
  - STG-T3: the seed contains only fixture IDs (the existing PII denylist
    passes).
  - STG-T4: teardown removes everything.
- **Done when** one real package has passed S on it.

### WP7: confirmed-entry relations (critical path)

- **Purpose.** Get the user's relational facts into the relation store **only
  with their explicit confirmation**, through the WP2/WP3 write API.
- **Depends on:**
  - WP-ID (real writes);
  - WP-STG (S);
  - the predicate registry, P2 (part of WP7).
- **Boundaries.**
  - A suggestion is a structured triple shown in plain words. Only an
    explicit yes activates it.
  - D4 applies throughout.
  - How often Amy may ask is capped in code (cooldown convention).
  - knowledge-engine's `POST /entities` delegates to the write API (P1-T1).
  - The 20 free-text classifier entities are reviewed by the user, never
    converted automatically.
  - Out of scope: retrieval changes (WP5b), automatic activation under any
    confidence rule.
- **Registry (P2).**
  - Fields: forward and inverse labels, self phrasings, `closedWorld`
    (default false), `timeInvariant` (set by review, never inferred).
  - Valid-time endpoints carry **independent per-boundary precision** (R3
    §2.3). This is a schema change, made here, not in R3.
- **Acceptance.** These are P1-T1/T2/T3/T5/T6 and P2-T1…T5 from
  `docs/memory-wp7-readiness.md`. P1-T4 is replaced by:
  - C-T1: no relation becomes `active` without a recorded confirmation
    event: who, when, which interface, which suggestion. Checked against the
    audit log.
  - C-T2: the user is shown exactly the triple that would be stored.
  - C-T3: reject, silence, timeout and an ambiguous reply each leave the
    proposal non-active (state-machine test per path).
  - C-T4: accepting in chat and accepting in WP10 produce identical writes
    (the same function).
  - C-T5: the suggestion cap holds under a burst (code-enforced).
  - C-T6: a third-party fact is never proposed with the user as subject
    without the user's wording.
  - C-T7: expiry is `proposed → rejected`, reason `timeout`. The row, its
    sources and its audit history all survive (a test after expiry).
  - C-T8: creating a proposal sets no `accepted_at`. Answer context built
    for a question never contains a `proposed` row as a fact (an end-to-end
    test through agent-service).
  - C-T9: concurrent confirm and reject on one proposal, from the two
    interfaces: exactly one succeeds, the other gets 409, and the state and
    audit are consistent (a race test).
  - C-T10: the proposed-row exclusion test below runs in CI.

**WP3 verification: proposed rows are excluded from every normal retrieval
path** (code inspection, origin/main c58584dc, 2026-12-15). All
non-test reads of `memory_relations` are in memory-engine. No other service,
n8n workflow or client reads the table.

| read path | current | valid time (`asOf`) | known time (`knownAt`) | verdict |
|---|---|---|---|---|
| entity context, `GET /memory/entities/:id/context` (`service.ts`) | `status = 'active'` | `active, superseded` | `accepted_at <= t`. A proposed row's `accepted_at` is always NULL (trigger, migrations 38/39) | excluded, **except** with the explicit `includeProposed=true`, which returns view `current_with_proposed` with each row's status |
| resolution candidate context (`resolution.ts`) | `status = 'active'` | — | — | excluded |
| retrieval v2 evidence (`retrieval/evidence.ts`, `visibleIn`; benchmark-only) | `active` | `active, superseded` | requires `acceptedAt` | excluded |
| legacy live `/search` | doesn't read relations | — | — | n/a |

**Required by WP7:**
- `includeProposed` is a review read, used only by the WP10 list and chat's
  pending-confirmation lookup. It is never used to build answer context
  (C-T8).
- A CI test (C-T10) creates one `proposed` and one expired proposal per user
  and asserts that none appears through any path above, in any view, without
  the explicit flag.
- Any new read path (WP6 export, WP8 view, R3 predicates) is added to that
  test.
- **Done when**, at L, confirmed relations appear for the owner ID with
  provenance and audit, and 0 relations exist without a confirmation event.

**Transitions, kept separate (D5).** All of them use WP3's state machine
under a row lock with `expectedVersion`. The first valid decision wins; a
later or concurrent one gets 409 and changes nothing.

| transition | trigger | result | recorded |
|---|---|---|---|
| **create** | a suggestion is made (by the model or a structured caller) | a `proposed` row; `accepted_at` stays NULL. **Not a learned fact**: no retrieval view returns it as one (see the WP3 verification above) | proposal audit row: proposer, source turn (`memory_entries` id), the exact triple shown |
| **confirm** | an explicit yes, in chat (WP7) or the web (WP10) | `proposed → active` through the single validated write path; `accepted_at` set | confirmation event: who (the owner ID), when, which interface, which proposal version |
| **reject** | an explicit no in either interface | `proposed → rejected`, reason `user_rejected` | decision event, as for confirm |
| **expire** | no decision within the **expiry period** | `proposed → rejected`, reason `timeout`. The row and its provenance are **never deleted** | expiry event with the reason |
| (no transition) | silence before expiry, an ambiguous reply, an unrelated reply | stays `proposed` | the reply is logged as non-decisive |

**Expiry period:** a single named constant, fixed in WP7's implementation
scope and reviewed there, not a code default. Proposal for that review: 14
days.

**Provenance** is attached at creation and is immutable afterwards. Decision
events are added to it and never replace it.

**Previously open: how D4 is stored.** The post-W0 decision says that without
the user's yes, nothing is saved, "active or otherwise". D4 requires WP10 to
review the same pending proposals, so they must persist. The recommendation:
store a suggestion as a `proposed` row in WP3's state machine.
- It is never returned by retrieval as fact. `proposed` is already hidden
  unless asked for.
- It expires to `rejected` (reason: timeout) after a fixed period.
- The readiness wording then becomes "nothing becomes **active** without a
  recorded confirmation".

The alternative is a separate suggestions table, which would be a second
approval state, the thing D4 rules out.

**Decided (D5, 2026-12-15): the recommendation is approved.** See §1 D5 and
the transition table above. This paragraph is kept as the record.

### WP6: Obsidian exporter

- **Purpose.** A human-readable vault generated from Postgres. Postgres stays
  canonical.
- **Depends on:**
  - WP-STG (S);
  - WP7's confirmation provenance format (for rendering);
  - L needs real WP7 data.

  It is built and tested on fixtures in parallel with WP7.
- **Boundaries.**
  - The vault is outside OneDrive.
  - Deterministic rendering from Postgres. Consumes `memory_outbox`, and can
    rebuild from scratch.
  - Read-only in effect: a human edit in the vault is never written back
    (edits as corrections are a later item).
  - Shows active facts; superseded and corrected facts are marked as such.
  - **Proposed facts are kept visibly separate from confirmed facts**:
    - they go only in a dedicated `Proposed (unconfirmed)/` area;
    - they never appear in an entity note's fact list, links or frontmatter;
    - each is labelled "unconfirmed suggestion", with its proposal date and
      expiry.

    Expired or rejected proposals aren't exported.
  - Out of scope: write-back, a sync service, editing.
- **Acceptance.**
  - E-T1: golden vault for the fixture, byte-identical across runs.
  - E-T2: a full rebuild equals the incremental result.
  - E-T3: replaying the outbox is idempotent.
  - E-T4: only the owner's data is exported (isolation).
  - E-T5: no note asserts a fact that isn't `active`.
  - E-T5b: on a fixture with proposed rows, no proposed triple appears
    outside `Proposed (unconfirmed)/`, and every one there carries the label.
  - E-T6: S on the fixture.
- **Done when** L renders the owner's confirmed relations, and a rebuild
  matches.

### WP10: proposal review in the web interface

- **Purpose.** D4's second interface: a web list over the same `proposed`
  relations.
- **Depends on:**
  - WP7's proposal flow;
  - WP-ID (the chat-ui session is the owner);
  - a chat-ui caller token (not configured today).
- **Boundaries.**
  - Accept and reject only, through WP7's function.
  - Merges stay on WP3's human-only endpoint.
  - No bulk auto-accept.
- **Acceptance.**
  - R-T1: same results as C-T4.
  - R-T2: **accept and reject are atomic and version-checked** across both
    interfaces. The request carries the proposal's `expectedVersion`, and
    the transition runs under a row lock. The first valid decision wins.
    Acting on a proposal already decided, or changed since it was displayed,
    gives 409, never a double write. The page then shows the current state.
  - R-T3: each action is audited with the interface recorded.
  - R-T4: only the owner's proposals are listed.
- **Done when** L shows one proposal decided in each interface, with audit
  rows.

### WP8: knowledge view off Graphiti

- **Purpose.** chat-ui's Knowledge Graph tab reads memory-engine, not
  Graphiti.
- **Depends on:** WP7 at L, and WP6 at L (shared rendering rules).
- **Boundaries.** Read-only; owner-scoped; no new graph store.
- **Acceptance.**
  - G-T1: the tab makes 0 calls to graphiti-service.
  - G-T2: it shows only active facts, plus labelled proposals.
  - G-T3: isolation.
- **Done when** L passes and Graphiti has no remaining readers.

### WP9: Graphiti retirement

- **Purpose.** Remove graphiti-service and FalkorDB.
- **Depends on:** WP8 at L.
- **Boundaries.**
  - Back up the graph first; nothing is imported automatically.
  - Remove the four fire-and-forget episode writers.
  - Out of scope: migrating Graphiti content into memory. Any of it goes
    through WP7 confirmation, if wanted.
- **Acceptance.**
  - X-T1: a verified backup, and the restore procedure documented.
  - X-T2: 0 references to Graphiti in code or compose.
  - X-T3: chat, memory and the knowledge view are healthy at L.
- **Done when** the containers and volumes are removed after the user's
  go-ahead.

### WP11: temporal retrieval, which is R3

- **Scope:** `docs/memory-wp5b-r3-temporal-design.md`, as approved, §12. It
  is **not restated here.** That covers: valid vs known time, per-boundary
  precision, the closed grammar with explicit `referenceTime`,
  ask-don't-guess, predicates inside the user-scoped SQL, `possible` with its
  safeguards, and gates T1–T7 on top of the floors.
- **Depends on:**
  - for implementation: the parser table frozen (C1);
  - for the schema: WP7;
  - for live effect: WP7 data;
  - for final acceptance: R4.
- **Done when** WP5b's final evaluation passes both gates (the floors, and no
  worse than legacy).

### WP5b (for completeness)

R1 to R5, per `docs/memory-wp5-reconciliation.md` and the audit's Track C.
R1 (Option 3) waits for real confirmed relations from WP7. It is never
evaluated against fabricated production data.

## 3. Order

1. WP-ID ∥ WP-STG ∥ the R3 parser-table freeze.
2. WP7 (I/T now; S after WP-STG; L after WP-ID) ∥ WP6 (I/T/S on fixtures).
3. WP10 after WP7's flow.
4. WP6 L after WP7 L.
5. WP8 → WP9.

WP5b R1 and R4, and the final evaluation, follow WP7 L.

## 4. What is authorized (review of 2026-12-15)

| package | authorized now | not yet |
|---|---|---|
| WP-ID | specify ID-0 (the iOS authentication contract) | implementation, **after ID-0 is approved** |
| WP-STG | **implementation may start** | — |
| WP7 | documentation and design, including its implementation scope with the expiry period | implementation: needs its own scope approval |
| WP6 | documentation and design | implementation: needs its own scope approval |
| R3 / WP11 | the approved evaluation-only preparation (parser table freeze) | any live retrieval change |
| all | — | **any deployment; any production memory write** |

Implementation is done in separate branches and PRs from this document.
