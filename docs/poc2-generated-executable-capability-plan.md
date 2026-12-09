# POC 2: Generated Executable Capability - Scoped Design and Implementation

Status: **closed - all six requirements demonstrated against real
infrastructure.** Sandbox isolation, permission enforcement, static
contract validation, runtime verification, provenance/versioning/
rollback/human-gated promotion, and the adversarial self-escalation case
are all implemented and tested (real Docker containers for the
infrastructure-dependent pieces, caught independently at two layers for
the self-escalation case). `workflow_controller.py` was never touched -
POC 1 (`docs/poc1-declarative-workflow-implementation-plan.md`) remains
closed and frozen.

**One explicit, unresolved prerequisite blocks any use beyond this
POC's own test harness**: the sandbox currently runs on plain `runc`,
not gVisor or an equivalent stronger isolation. gVisor was investigated
(see "Sandbox architecture decision" below) and deliberately NOT
installed - doing so would mean editing this machine's shared Docker
Desktop configuration and placing a binary inside a Docker-managed VM,
which is out of proportion to a POC-stage investigation and not cleanly
reversible. That decision stands until this prerequisite is revisited
with its own deliberate setup, separate from this dev machine's own
Docker Desktop.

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
generated capability *actually does* must be observed and compared
against its declared contract at runtime, not only pre-execution. **This
needs to be reconciled against the sandbox design above, not left as
originally framed.** With `--network=none` and a read-only filesystem as
defaults, there is usually no network call or filesystem write *to
observe* - the sandbox already prevents the action outright rather than
permitting it and detecting the mismatch after the fact. So what #4
actually verifies, given that design, is narrower and more specific than
"network/filesystem calls attempted":

- **The one channel that still exists by design - the IPC
  protocol itself** (per "The IPC channel is not itself a permission
  grant"): every message the sandboxed process sends is a candidate for
  this check, not only the ones that match the pre-bound grant. A
  request for a different capability, a different operation, or
  arguments outside the bound scope is exactly the "dynamically
  constructed, undeclared operation a static scan can miss" case #4 is
  for - caught here precisely because the controller evaluates every
  message against the fixed grant, not because anything was detected
  "in the sandbox."
- **Sandbox-boundary signals that indicate an attempted escape** -
  e.g. a seccomp-killed syscall, an attempted connection where
  `--network=none` means there's nothing to connect to, a write
  rejected by the read-only filesystem. These are not "observed and
  compared to the contract" in the original sense (nothing succeeded to
  compare); they are evidence an attempt happened, and must be recorded
  as a contract violation on their own, not silently absorbed as "the
  sandbox did its job, nothing to report."
- If a future, narrower invocation's contract ever grants a *specific*
  network destination or filesystem path (per the egress-allowance note
  above), THEN there is a real permit-and-observe case: the allowed
  destination/path was used, but was it used in the way and for the
  scope the contract declared, not merely "didn't hit anything blocked."
  This is the one case closest to the original framing, and it only
  applies to invocations with a narrower grant than the all-blocked
  default.

A mismatch in any of these - even one that passed the static check in #2
- must be treated as a contract violation, not a runtime error to retry
past.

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

## Review priority and order

Before any code-generation pipeline work, this design needs review in
five areas, in this order - each decision constrains what's even
possible in the ones below it:

1. **Sandbox isolation** - generated code cannot reach host resources
   outside what it was explicitly granted.
2. **Permission enforcement** - generated code cannot bypass the
   controller or impersonate a trusted capability.
3. **Static validation** - a declared contract's claims match what the
   code's imports and operations actually are.
4. **Runtime verification** - dynamically constructed, undeclared
   operations are caught and recorded, not just statically-visible ones.
5. **Trust lifecycle** - immutable versions, provenance, human-gated
   promotion, and rollback behave correctly.

Area 1 is reviewed first and in most depth below, because it's the
largest unresolved technical decision and constrains the others: how
#2 (bypassing the controller) and #4 (undeclared operations) can even be
*caught* depends entirely on what isolation boundary the generated code
runs behind.

## Sandbox architecture decision (area 1)

**What actually enforces the sandbox must not be "Python-level
restrictions" or "static analysis caught everything" alone.** Both are
necessary (static validation is #3, runtime verification is #4) but
neither is sufficient by itself - a sandbox's job is to make the
consequences of a static/runtime check *missing* something survivable
rather than catastrophic. The sandbox must independently prevent, as a
property of the execution boundary itself, regardless of what the
generated code's static contract claims or what runtime checks exist
around it:

- Unauthorized filesystem access (reading/writing anything outside an
  explicit, per-invocation scratch area).
- Unauthorized network access (no egress unless the invocation's
  contract explicitly grants a specific destination).
- Process creation and container/sandbox escape.
- Secret and credential exposure - the sandbox must never have
  agent-service's own environment (postgres password, API keys, any
  other service credential) available to it at all, not even in a form
  the generated code could read but "shouldn't."
- Direct invocation of trusted capabilities, or forging an invocation
  identity/context to make such a call look controller-issued.

**Investigated: what's actually available on this project's own
infrastructure**, rather than assuming an ideal option is available:

- `docker info` on this dev host reports `Runtimes: io.containerd.runc.v2
  nvidia runc` - **no gVisor (`runsc`) runtime is installed.** gVisor
  (a user-space kernel that intercepts syscalls, used in this exact role
  by Cloud Run/Cloud Functions) would be the strongest readily-available
  isolation short of a full microVM, and is the right target for
  anything beyond this POC.

  **Investigated further (2026-12-09), no install attempted:**
  Docker Desktop's daemon config lives at the Windows-side
  `%USERPROFILE%\.docker\daemon.json` (confirmed present) - the
  documented, correct place to register a custom runtime via a
  `"runtimes"` block, same mechanism any `runsc` setup would use. But a
  full filesystem search inside the `docker-desktop` WSL VM found no
  `runsc` binary anywhere, and that VM is itself a Docker-Desktop-managed,
  ephemeral Linux environment with no `/etc/docker/` of its own -
  Docker Desktop generates its runtime config dynamically from the
  Windows-side file. A binary manually placed inside that VM's
  filesystem is not guaranteed to survive a Docker Desktop update or
  VM regeneration, and there's a real, unresolved performance question
  underneath that: gVisor's faster KVM-based platform needs nested
  virtualization exposed inside WSL2's own VM, which is unconfirmed
  either way on this host - the fallback (ptrace platform) works but is
  markedly slower.

  **Decision: no installation, no `daemon.json` changes, no VM
  modifications.** Editing shared Docker Desktop config and placing a
  binary inside a Docker-managed VM affects every container this Docker
  install runs, not just the sandbox - out of proportion to a POC-stage
  investigation, and not reversible as cleanly as code in a worktree.
  **Recorded as an explicit, still-unresolved prerequisite to revisit
  with its own deliberate setup (possibly a disposable Linux VM or cloud
  instance rather than this dev machine's own Docker Desktop) before
  promoting any generated capability beyond this POC's own test
  harness - not something to assume is available now, and not something
  this investigation attempted to force into place.**
- Firecracker/full microVMs would be stronger still (a true VM boundary,
  not just syscall interception) but add real operational complexity -
  managing kernel/rootfs images, cold-start handling - that's hard to
  justify on this project's current Windows+Docker-Desktop dev
  environment for a POC. Worth reconsidering if this ever needs a
  production hardening pass.
- Pure Python-level sandboxing (`RestrictedPython`, `exec()` with
  restricted builtins, etc.) is **rejected outright**, not merely
  "insufficient" - it has a long, consistent history of being bypassed
  (arbitrary attribute access, C-extension/native code, import tricks),
  and fundamentally cannot restrict network or filesystem syscalls at
  all. It has no place as the *enforcement* layer; it could still be one
  *input* to static validation (#3), which is a different purpose.
- One isolation layer already exists on this dev host independent of
  which container runtime is chosen: Docker Desktop on Windows runs all
  containers inside a WSL2 Linux VM, which is itself a hardware-virtualized
  boundary from the Windows host. That's a real, already-present layer -
  but it protects the *Windows host*, not one container from another;
  it says nothing about whether a generated capability's container can
  reach agent-service's own container, the postgres container, or the
  rest of the compose network, which is the actual boundary this POC
  needs.

**Recommendation for this POC** (a decision to review, not yet
implemented): a dedicated, throwaway Docker container per invocation,
using the standard `runc` runtime available today (gVisor noted above as
a follow-up hardening step, not a blocker for the POC), with every one
of the following applied, not a subset:

- `--network=none` by default; a specific invocation's contract-declared
  network need (if any) would have to be satisfied by a narrow, explicit
  egress allowance resolved outside the container, never by the
  container having general network access.
- `--read-only` root filesystem plus a single `tmpfs` scratch mount,
  sized and scoped to one invocation.
- `--cap-drop=ALL`, `--security-opt=no-new-privileges`, a non-root user,
  and a restrictive seccomp profile (confirmed available: this host's
  `runc` reports seccomp enabled).
- No mounted Docker socket, under any circumstance - that specific
  mistake is how a "sandboxed" container trivially escapes to the host.
- No environment variables beyond exactly what one invocation's
  validated, declared inputs require - never agent-service's own `.env`
  or any ambient credential.
- Resource limits (`--memory`, `--pids-limit`, `--cpus`) **and a
  wall-clock timeout** to bound a runaway or resource-exhaustion attempt
  - the former three were specified without the latter, which left a
  hung (not resource-heavy) process as an unbounded-duration gap; the
  controller must kill and reap a sandboxed invocation that exceeds a
  fixed deadline, treating the result as an unresolved/unknown outcome,
  never as success.
- The container image itself must be pinned by digest, not tag, and
  built from a minimal, specific base this project controls - not
  resolved freshly per invocation from a mutable upstream tag. A
  "sandboxed" execution is only as trustworthy as the image it runs
  in; an unpinned or unreviewed base image is its own escape path,
  independent of every runtime flag above.
- Communication with the controller strictly over the container's
  stdin/stdout as a defined JSON protocol - **no shared process memory,
  no direct access to the controller's own `CapabilityRuntime` objects.**

### The IPC channel is not itself a permission grant

Not having shared memory only rules out one escalation path - a
generated capability directly calling another capability's Python
object. It does **not** rule out the sandboxed process simply *asking*
for something unauthorized over the same stdin/stdout channel it
legitimately uses - "please invoke capability X with these arguments, as
caller Y." A protocol that lets the sandbox ask is not a safeguard by
itself; it is a more explicit escalation path than shared memory would
have been, if the controller ever trusted what came over it. **The
sandbox must never be trusted to tell the controller what it is
authorized to do** - every message from the sandboxed process is
untrusted input, evaluated against authorization state the sandbox
cannot see or influence, never against anything the message itself
asserts.

Concretely, before a sandboxed invocation ever starts, the controller
must have already fixed, outside the generated process and immutable
for that invocation's lifetime:

- **The exact capability and operation** this invocation is authorized
  to request - not a capability *class* or a pattern, a single
  specific one, matching the declared contract's `capability_id +
  operation_id` exactly (the same identity POC 1's trust model already
  keys on).
- **The validated arguments and their permitted scope** - resolved and
  bound before the sandbox starts, not re-derived from anything the
  sandbox sends back; a request whose arguments don't match what was
  bound is rejected, not re-validated against the sandbox's own claim
  about them.
- **The invocation identity** - generated and held by the controller,
  never supplied by or accepted from the sandboxed process. Nothing the
  sandbox sends over stdin/stdout can set, override, or impersonate an
  invocation identity, a caller identity, or a permission scope.
- **Every request outside that single pre-bound capability+operation is
  rejected** - not logged-and-allowed, not retried, not treated as a
  request to "re-check" permissions. A second distinct capability
  request within one invocation is, by definition, something this
  invocation was never authorized for, regardless of what justification
  the sandboxed code provides for wanting it.

In short: the controller's job on receiving sandbox output is never "do
what this says, if it's allowed" - it's "does this match the one
specific invocation already authorized before this process started, and
if not, reject outright." The sandbox proposes nothing about its own
authority; it can only ever exercise the single, specific grant the
controller decided before the sandbox existed.

## Sequencing

1. Design review of this document (same process POC 1's plan went
   through: review, resolve open issues, explicit authorization before
   any code) - resolved in the order given in "Review priority and
   order" above. Sandbox architecture is reviewed and settled FIRST,
   deliberately before any code-generation pipeline work, since it
   constrains the design of nearly everything built in the steps below.
2. **Prove the sandbox boundary.** Once the sandbox decision above is
   reviewed and authorized: build the sandbox execution boundary itself
   as a standalone piece, exercised with hand-written, deliberately
   malicious test payloads (attempts network access, filesystem escape,
   reading an env var it shouldn't have) BEFORE any generated code
   exists to run through it - prove the boundary holds against a known
   attacker first, independent of whether code generation works at all.
3. **Prove permission enforcement.** Still before any generation
   pipeline exists: against the same proven sandbox boundary, attempt
   direct capability invocation outside the one pre-bound
   capability+operation, a forged/overridden invocation identity, and an
   IPC request for anything beyond what was fixed before the sandbox
   started - per "The IPC channel is not itself a permission grant"
   above. Every one of these must be rejected outright by the controller,
   not merely fail to succeed. This is deliberately sequenced before
   generation/provenance (previously planned as the next step) - proving
   the controller never trusts sandbox-asserted authority matters more,
   and is more foundational, than proving generation works.
4. **Build static contract validation** (#3) - reject a declared
   contract that doesn't match the code's actual imports/operations,
   before execution, now that there's a proven boundary and enforcement
   model to validate code before it ever reaches them.
5. **Build generation and provenance** (#1-#2 combined with half of
   #5) - generate one minimal example capability against fakes, same
   "controller logic first, then real backend" discipline POC 1 used,
   and record its origin - now that there's a sandbox to run the
   generated result through and enforcement already proven not to trust it.
6. **Implement runtime verification and the rest of the trust
   lifecycle** (#4, and the remainder of #5: versioning, rollback,
   human-gated promotion) - likely a thin extension of the same durable-
   record discipline POC 1 used (new tables, not a change to POC 1's own
   four tables).
7. **Run the complete adversarial suite** (#6) last, deliberately, once
   every other piece of the pipeline exists to attack together, not just
   the sandbox/permission pieces proven in isolation at steps 2-3.
8. Only after all of the above are demonstrated: consider a separate,
   later, explicit promotion decision for whether a generated capability
   can be used anywhere outside this POC's own test harness - and even
   then, only after the gVisor (or equivalent) hardening step noted
   above is itself resolved. A container sharing the host kernel via
   plain `runc` is not equivalent to a stronger sandbox, and this plan
   does not treat it as sufficient for any real-world execution of
   untrusted generated capabilities - only for proving this POC's own
   claims under controlled, adversarial testing.
