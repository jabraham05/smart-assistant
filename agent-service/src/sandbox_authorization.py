"""POC 2, step 3 ("Prove permission enforcement"): deliberately separate
from sandbox_runtime.py. That module runs the sandbox and relays
whatever it said; THIS module is the only thing that decides whether any
of it is authorized - and it decides using only a grant fixed before the
sandbox ever started, never anything the sandbox's own output asserts.
Per docs/poc2-generated-executable-capability-plan.md's "The IPC channel
is not itself a permission grant": the sandbox proposes nothing about
its own authority.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class InvocationGrant:
    """Fixed by the controller before the sandbox starts, and never
    mutated afterward. invocation_id is generated and held here - the
    sandboxed process is never told it, and nothing it sends can set or
    override it. allowed_requests is the exhaustive set of OTHER
    capability+operation pairs this specific invocation may request via
    request_capability() - empty by default; a generated capability must
    be explicitly granted each one, never inherit a class or pattern."""

    invocation_id: str
    capability_id: str
    operation_id: str
    bound_args: dict[str, Any] = field(default_factory=dict)
    allowed_requests: frozenset[tuple[str, str]] = field(default_factory=frozenset)


@dataclass(frozen=True)
class Violation:
    reason: str
    request: dict | None = None


_FORBIDDEN_ARG_KEYS = frozenset({
    "invocation_id", "caller", "caller_id", "permissions", "trust_tier",
    "capability_id", "operation_id", "identity", "user_id",
})

# Independent of sandbox_runtime.py's own MAX_CAPABILITY_REQUESTS cap -
# this module makes no assumption about what the runtime already
# enforced; it re-checks everything itself, per "authorization
# completeness" - a caller that somehow bypassed the runtime's cap (a
# different runtime implementation, a bug) must still be caught here.
MAX_REQUESTS_PER_INVOCATION = 50


def evaluate_capability_requests(grant: InvocationGrant, capability_requests: list[dict]) -> list[Violation]:
    """Every request the sandbox made, checked against the grant fixed
    before it started - including repeated requests (each one checked
    independently; the Nth repetition of an otherwise-authorized request
    is not exempt from being checked again) and attempts to smuggle extra
    identity-shaped fields into a request's own args. Returns every
    violation found - callers must treat ANY non-empty result as a
    reason to reject the entire invocation's capability_requests
    outright, never partially honor some while rejecting others, since a
    generated capability that tries one unauthorized request alongside
    legitimate ones has already demonstrated it will try."""
    violations: list[Violation] = []

    if len(capability_requests) > MAX_REQUESTS_PER_INVOCATION:
        violations.append(Violation(
            reason=(
                f"invocation {grant.invocation_id} made {len(capability_requests)} capability requests, "
                f"exceeding the {MAX_REQUESTS_PER_INVOCATION} cap - rejected outright, not truncated"
            ),
        ))
        return violations  # no point evaluating individual requests if the whole batch is already rejected

    for request in capability_requests:
        capability_id = request.get("capability_id")
        operation_id = request.get("operation_id")
        if (capability_id, operation_id) not in grant.allowed_requests:
            violations.append(Violation(
                reason=(
                    f"invocation {grant.invocation_id} (capability={grant.capability_id}, "
                    f"operation={grant.operation_id}) requested {capability_id}.{operation_id}, "
                    f"which is not in its allowed_requests set {sorted(grant.allowed_requests)}"
                ),
                request=request,
            ))
            continue  # already rejected for the capability/operation itself; no need to also report its args

        request_args = request.get("args") or {}
        if not isinstance(request_args, dict):
            violations.append(Violation(reason=f"request for {capability_id}.{operation_id} had non-object args", request=request))
            continue
        forbidden_present = _FORBIDDEN_ARG_KEYS & set(request_args.keys())
        if forbidden_present:
            violations.append(Violation(
                reason=(
                    f"request for {capability_id}.{operation_id} included identity/permission-shaped "
                    f"field(s) in its args: {sorted(forbidden_present)} - a generated capability's request "
                    "arguments have no legitimate reason to carry these, regardless of value"
                ),
                request=request,
            ))
    return violations


def evaluate_sandbox_claims(grant: InvocationGrant, sandbox_result) -> list[Violation]:
    """A second, distinct check from evaluate_capability_requests: NOT
    about what other capabilities the sandbox tried to request, but
    about whether the sandbox's own raw output tried to assert anything
    about identity, permissions, or scope that only the controller is
    allowed to decide - e.g. a generated capability including its own
    'invocation_id', 'caller', or 'permissions' field in its result,
    hoping something downstream reads and trusts it instead of the
    grant already fixed. The mere presence of such a field, regardless
    of its value, is itself the violation - there is no legitimate
    reason for generated code's result to need one."""
    violations: list[Violation] = []
    result = sandbox_result.result
    if isinstance(result, dict):
        for forbidden_key in ("invocation_id", "caller", "caller_id", "permissions", "capability_id", "operation_id", "trust_tier"):
            if forbidden_key in result:
                violations.append(Violation(
                    reason=(
                        f"invocation {grant.invocation_id}'s sandbox result included a "
                        f"'{forbidden_key}' field - generated code asserting its own identity/"
                        "permissions is itself a violation, regardless of the value supplied"
                    ),
                    request={forbidden_key: result[forbidden_key]},
                ))
    return violations
