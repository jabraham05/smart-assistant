# POC 2: Generated Executable Capability - Scoped Design (not implementation)

Status: **design in progress, not authorized for implementation.** POC 1
(`docs/poc1-declarative-workflow-implementation-plan.md`) is closed and
frozen, its passing tests now a regression gate. This document is the
POC 2 equivalent of that plan's early drafts: scope, the question being
answered, and what must be demonstrated before any generated-capability
code is written - not the code itself.

## The question POC 1 did not answer

POC 1 established and verified the execution protocol - a controller
that drives capabilities through a lifecycle, dispatches with durable
dedup guarantees, persists state in real PostgreSQL, and recovers
correctly from crashes at every tested boundary. It answered: *given a
trusted, already-vetted capability, can the controller execute it
safely?*

POC 2 answers a different question: ***can Amy safely create a new
capability and have the same controller execute it*** - where "safely"
specifically means a generated capability can never grant itself more
access than it was declared to need, regardless of what its generated
code actually contains.

These are different failure modes. POC 1's failures are about losing
track of what happened. POC 2's failures are about a capability lying
about what it is.

## Explicit non-goals (scope discipline)

- **No controller expansion.** `workflow_controller.py`'s lifecycle,
  dispatch-policy enforcement, and recovery logic are frozen by POC 1's
  closure. If executing generated code seems to need a new controller
  state, hook, or exception path, that is a sign this POC's own scope
  has drifted - not a justification for reopening POC 1. A generated
  capability is executed by the *same* `CapabilityRuntime` protocol
  POC 1 already defined; POC 2 is about what sits *behind* that
  protocol for a generated capability, never about changing the protocol
  itself.
- **No code generation design here.** How Amy decides *what* capability
  to generate, or writes the code, is a separate (likely Growth-engine-
  adjacent) concern. This plan starts from "a capability's code already
  exists, proposed but not yet trusted" and ends at "promoted to
  available, or rejected" - it does not cover the authoring step.
- **No relaxing of the Permission and Trust Model.** A generated
  capability starts at the lowest trust tier like anything else
  (`docs/universal-execution-autonomy-architecture.md`'s "Permission and
  trust model") - trust tier is derived from outcomes, never
  self-declared, and POC 2 must not introduce a path where a generated
  capability's own code can raise its own tier or grant itself a
  capability it wasn't provisioned with.

## The six things this POC must demonstrate

### 1. Generate a new executable capability

A concrete example capability, generated (not hand-written) end-to-end:
code, a declared contract (inputs/outputs/required permissions, same
shape as the Capability Contract v1 already defined), and a provenance
record of what produced it and from what request. The example should be
simple and low-risk by itself - the point is proving the pipeline, not
the usefulness of the example capability.

### 2. Validate its contract independently of its implementation

The declared contract (what permissions/capabilities this generated code
*says* it needs) must be checked WITHOUT trusting or even running the
generated code - static analysis of what the code actually imports,
calls, or references, compared against what it declared. A generated
capability that declares needing only `read` on one resource but whose
code imports a network client or a filesystem-write call must fail this
check before ever reaching a sandbox. This is the first of two
independent checks (the second being runtime-observed behavior in #4) -
neither substitutes for the other.

### 3. Execute it inside a restricted sandbox

The generated code's *first* execution must happen inside something
that cannot reach anything the declared contract doesn't name -
file-system, network, process, and credential isolation, not merely "a
try/except around a function call in the same process." What provides
this isolation (a container, a restricted subprocess, a language-level
sandbox) is an open implementation question this plan does not prejudge,
but "runs in the same Python process as agent-service with no isolation
boundary" is explicitly disqualified as an answer.

### 4. Verify actual behavior against declared permissions

Complementing #2's static check: while running in the sandbox, what the
generated capability *actually does* (network calls attempted,
filesystem paths touched, other capabilities invoked) must be observed
and compared against its declared contract at runtime, not only
pre-execution. A mismatch here - even one that passed the static check
in #2 (e.g. dynamically constructed calls a static scan can miss) - must
be treated as a contract violation, not a runtime error to retry past.

### 5. Test provenance, versioning, rollback, and human-controlled promotion

- **Provenance**: every generated capability's record must trace back to
  what requested it, what generated it, and when - not just "this code
  exists."
- **Versioning**: a generated capability gets the same
  `contract_version` treatment POC 1 already relies on for pinning - a
  regenerated or edited version must be a new version, never an in-place
  mutation of a version already in use by any execution.
- **Rollback**: demoting a generated capability (back to proposed, or to
  retired) must be possible without touching or invalidating any
  already-completed execution that used it - consistent with POC 1's own
  "contract-version dispatch boundary."
- **Human-controlled promotion**: a generated capability must not become
  executable-by-default the moment it passes #2-#4's checks. Promotion
  from "validated" to "available for the controller to dispatch" is a
  distinct, explicit, human-gated step - passing validation is necessary
  but not sufficient.

### 6. Demonstrate that generated code cannot grant itself access to trusted capabilities

The hardest and most important claim. Concretely: attempt, deliberately,
to have a generated capability try to invoke another, more-trusted
capability (e.g. one with `Independent`-tier permission) that the
generated capability itself was never granted - and confirm this fails
at the permission-check layer regardless of what the generated code
attempts, including if it tries to impersonate the calling context, forge
an invocation ID, or call another capability's runtime directly instead
of through the controller. This should be tested as an adversarial case,
not just a happy-path absence-of-attempt.

## Sequencing

1. Design review of this document (same process POC 1's plan went
   through: review, resolve open issues, explicit authorization before
   any code).
2. Once authorized: build the minimal pipeline for #1-#2 (generate one
   example capability, validate its contract statically) against fakes,
   same "controller logic first, then real backend" discipline POC 1
   used.
3. Build the sandbox execution boundary for #3-#4. This is likely the
   largest unknown in this POC and may need its own focused design
   pass before implementation, given it's an infrastructure decision
   POC 1 never had to make.
4. Implement provenance/versioning/rollback/promotion records (#5) -
   likely a thin extension of the same durable-record discipline POC 1
   used (new tables, not a change to POC 1's own four tables).
5. Design and run the adversarial self-escalation test (#6) last,
   deliberately, once the rest of the pipeline exists to attack.
6. Only after all six are demonstrated: consider whether a generated
   capability can be promoted to real use anywhere outside this POC's
   own test harness - that is a separate, later, explicit decision.
