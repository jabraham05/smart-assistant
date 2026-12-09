"""POC 2, step 4 ("Build static contract validation"): checks a
generated capability's declared contract against what its code's AST
actually contains - WITHOUT ever executing it. Deliberately separate
from sandbox_runtime.py (executes untrusted code) and
sandbox_authorization.py (decides whether a REQUEST made during
execution is authorized) - this module makes neither kind of decision;
it only answers "is the code consistent with what it claims, before it
ever runs." Per docs/poc2-generated-executable-capability-plan.md:
"None should be allowed to substitute for another."

Passing this check is necessary but never sufficient - it does not
establish runtime safety by itself (that's what the sandbox and the
authorization layer are for). This module's only job is to reject a
declared contract that's already inconsistent with the code before
spending a sandboxed execution on it at all.

**Fails closed.** Anything this validator cannot confidently classify
as safe is a violation, not a pass - a restricted language subset
(no dynamic imports, no eval/exec/compile outside sandbox/entrypoint.py's
own fixed exec() call, no reflection-based access, no unresolved dynamic
calls) rather than an attempt to enumerate every possible attack. If a
future legitimate pattern needs support, it must be added here
explicitly and reviewed, never worked around by loosening the default.
"""

from __future__ import annotations

import ast
from dataclasses import dataclass, field


@dataclass(frozen=True)
class DeclaredContract:
    """What a generated capability's own contract claims - same shape as
    Capability Contract v1, narrowed to what this validator checks.
    allowed_imports is an explicit, closed set (stdlib module top-level
    names) - never inferred from the code itself, since that would let
    the code's own claims about itself stand in for review."""

    capability_id: str
    operation_id: str
    allowed_imports: frozenset[str] = field(default_factory=frozenset)
    allowed_requests: frozenset[tuple[str, str]] = field(default_factory=frozenset)


@dataclass(frozen=True)
class StaticViolation:
    reason: str
    lineno: int | None = None


# Reflection, dynamic-import, and dynamic-execution names that defeat
# static analysis by construction - rejected outright, not evaluated
# case by case, because there is no static check that can see through
# them reliably.
_FORBIDDEN_NAMES = frozenset({
    "eval", "exec", "compile", "__import__", "importlib",
    "globals", "locals", "vars", "getattr", "setattr", "delattr", "hasattr",
    "__builtins__", "__loader__", "__class__", "__subclasses__", "__bases__", "__mro__",
})


def validate_static_contract(code: str, contract: DeclaredContract) -> list[StaticViolation]:
    """Returns every violation found - callers must treat ANY non-empty
    result as a reason to reject the capability outright, same
    all-or-nothing treatment sandbox_authorization.py uses for runtime
    requests. A contract this validator cannot confidently clear is not
    "probably fine" - FAIL CLOSED."""
    try:
        tree = ast.parse(code)
    except SyntaxError as exc:
        return [StaticViolation(reason=f"code does not parse as Python: {exc}", lineno=getattr(exc, "lineno", None))]

    violations: list[StaticViolation] = []
    for node in ast.walk(tree):
        violations.extend(_check_node(node, contract))
    return violations


def _check_node(node: ast.AST, contract: DeclaredContract) -> list[StaticViolation]:
    lineno = getattr(node, "lineno", None)

    if isinstance(node, ast.Import):
        return [
            StaticViolation(reason=f"import of '{alias.name}' is not in this capability's declared allowed_imports", lineno=lineno)
            for alias in node.names
            if alias.name.split(".")[0] not in contract.allowed_imports
        ]

    if isinstance(node, ast.ImportFrom):
        module = node.module or ""
        if module.split(".")[0] not in contract.allowed_imports:
            return [StaticViolation(reason=f"import from '{module}' is not in this capability's declared allowed_imports", lineno=lineno)]
        return []

    if isinstance(node, ast.Name) and node.id in _FORBIDDEN_NAMES:
        return [StaticViolation(reason=f"use of forbidden name '{node.id}' - reflection/dynamic-execution names are never permitted", lineno=lineno)]

    if isinstance(node, ast.Attribute) and node.attr in _FORBIDDEN_NAMES:
        return [StaticViolation(reason=f"use of forbidden attribute '.{node.attr}' - reflection/dynamic-execution names are never permitted", lineno=lineno)]

    if isinstance(node, ast.Call):
        return _check_call(node, contract)

    return []


def _check_call(node: ast.Call, contract: DeclaredContract) -> list[StaticViolation]:
    lineno = getattr(node, "lineno", None)
    func = node.func

    # Only two call shapes are recognized at all: a bare name (`foo(...)`)
    # or a single-level attribute access on a name (`module.foo(...)`).
    # Anything else - calling the result of a subscript, a lambda, a
    # comprehension, a chained/dynamic attribute lookup - is an
    # "unresolved dynamic call" per the restricted language subset, and
    # is rejected outright rather than partially analyzed.
    if isinstance(func, ast.Name):
        func_name = func.id
    elif isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
        func_name = func.attr
    else:
        return [StaticViolation(reason="unresolved dynamic call - only direct name or single-level attribute calls are supported", lineno=lineno)]

    if func_name != "request_capability":
        return []

    # request_capability's capability_id/operation_id arguments must be
    # literal strings the validator can read directly - a request built
    # from a variable, a function call, or string concatenation cannot
    # be checked against allowed_requests at all, and is rejected rather
    # than assumed to resolve to something authorized.
    if len(node.args) < 2 or not isinstance(node.args[0], ast.Constant) or not isinstance(node.args[1], ast.Constant):
        return [StaticViolation(
            reason="request_capability() called with a non-literal capability_id/operation_id - cannot be statically verified, rejected",
            lineno=lineno,
        )]

    capability_id, operation_id = node.args[0].value, node.args[1].value
    if (capability_id, operation_id) not in contract.allowed_requests:
        return [StaticViolation(
            reason=f"request_capability('{capability_id}', '{operation_id}') is not in this capability's declared allowed_requests",
            lineno=lineno,
        )]
    return []
