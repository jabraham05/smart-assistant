"""ID-0 step 4: caller authentication (docs/memory-wp-id-0-auth-contract.md
rev 3, §3.2; caller inventory: docs/memory-wp-id-0-step4-callers.md).

Who is calling comes from a server-side caller credential, never from the
request: AGENT_SERVICE_TOKENS="chat-ui:<secret>,dev-harness:<secret>,..."
(same shape and rules as memory-engine's MEMORY_API_TOKENS). Which user a
turn belongs to comes from X-Amy-Principal, accepted only within that
caller's allow-list. Both are checked independently: a valid caller can't
assert an identity outside its policy, and an identity claim without a
caller credential counts for nothing.

AGENT_SERVICE_AUTH:
- "log" (the default, and the only mode step 4 deploys): every decision is
  logged; nothing is blocked except a disabled caller (discord-bot, ID-T9).
  A request without a verified principal is still served, but always as the
  safe test identity: a body userId / query user_id is never authority.
- "enforce" (rollout step 6, separately approved): violations are refused.

Credentials never appear in logs: only the caller NAME of a matched token,
and the category of a claimed identity (owner / test / other#<hash>).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
from dataclasses import dataclass, field

logger = logging.getLogger("agent_service.caller_auth")

MODES = ("log", "enforce")
MIN_SECRET_LEN = 16
PRINCIPAL_HEADER = "x-amy-principal"
# Health and API docs: no credential, never logged. event-bus's display
# health probe uses GET /; staging readiness probes use /docs.
PUBLIC_PATHS = frozenset({"/", "/docs", "/redoc", "/openapi.json", "/docs/oauth2-redirect"})
# Routes that act for a user: a verified principal is required.
USER_SCOPED_PATHS = frozenset({"/webhook", "/user-profile"})


@dataclass(frozen=True)
class CallerPolicy:
    # Path prefixes this caller may use; "" means every route.
    routes: tuple[str, ...]
    may_assert_owner: bool
    may_assert_test: bool
    disabled: bool = False


# Deliberately small and explicit: adding a caller is a reviewed code change,
# not an environment edit (memory-engine's rule too).
CALLER_POLICIES: dict[str, CallerPolicy] = {
    # Asserts the principal of the credential it verified (step 3).
    "chat-ui": CallerPolicy(routes=("",), may_assert_owner=True, may_assert_test=True),
    # Developer/eval scripts (dev-harness, step 1): test identities only.
    "dev-harness": CallerPolicy(routes=("/webhook",), may_assert_owner=False, may_assert_test=True),
    # Growth tools inside a turn; /growth/* isn't user-scoped.
    "skills-mcp": CallerPolicy(routes=("/growth/",), may_assert_owner=False, may_assert_test=False),
    # Disabled for the initial rollout (contract §3.7.4): always refused.
    "discord-bot": CallerPolicy(routes=(), may_assert_owner=False, may_assert_test=False, disabled=True),
}


def is_test_identity(principal: str) -> bool:
    """The contract's test identities: `test` and `eval-*`."""
    return principal == "test" or principal.startswith("eval-")


def parse_tokens(raw: str | None) -> dict[str, str]:
    """secret -> caller name. Unknown names and short secrets are dropped (by name, never by value)."""
    tokens: dict[str, str] = {}
    for part in (raw or "").split(","):
        name, sep, secret = part.partition(":")
        name, secret = name.strip(), secret.strip()
        if not sep or not name:
            continue
        if name not in CALLER_POLICIES:
            logger.warning("AGENT_SERVICE_TOKENS: ignoring a token for unknown caller %r", name)
            continue
        if not secret:
            continue  # an unset ${VAR} in compose renders as "name:" — nothing configured
        if len(secret) < MIN_SECRET_LEN:
            logger.warning("AGENT_SERVICE_TOKENS: ignoring the token for %r (shorter than %d chars)", name, MIN_SECRET_LEN)
            continue
        tokens[secret] = name
    return tokens


@dataclass(frozen=True)
class AuthSettings:
    mode: str
    tokens: dict[str, str]
    owner_id: str
    allow_test_identities: bool

    @property
    def callers(self) -> list[str]:
        return sorted(set(self.tokens.values()))


def settings_from_env(env: dict[str, str]) -> AuthSettings:
    mode = (env.get("AGENT_SERVICE_AUTH") or "log").strip().lower()
    if mode not in MODES:
        raise RuntimeError(f"AGENT_SERVICE_AUTH must be one of {MODES}, got {mode!r}")
    settings = AuthSettings(
        mode=mode,
        tokens=parse_tokens(env.get("AGENT_SERVICE_TOKENS")),
        owner_id=(env.get("AMY_OWNER_ID") or "").strip(),
        allow_test_identities=env.get("AMY_ALLOW_TEST_IDENTITIES") == "1",
    )
    if mode == "enforce":
        # Fail closed at startup rather than serve with nothing to check against (ID-T4).
        if not settings.tokens:
            raise RuntimeError("AGENT_SERVICE_AUTH=enforce but AGENT_SERVICE_TOKENS has no valid caller token")
        if not settings.owner_id:
            raise RuntimeError("AGENT_SERVICE_AUTH=enforce but AMY_OWNER_ID is not set")
    return settings


@dataclass
class Decision:
    public: bool = False
    caller: str | None = None
    # The verified principal: set only for an authenticated caller asserting
    # an identity its policy allows. Handlers may trust it; nothing else.
    principal: str | None = None
    violations: list[str] = field(default_factory=list)
    # HTTP status this request is refused with in the CURRENT mode, or None.
    refuse_status: int | None = None


def _match_caller(tokens: dict[str, str], authorization: str | None) -> tuple[str | None, str]:
    if not authorization:
        return None, "missing"
    scheme, _, value = authorization.strip().partition(" ")
    value = value.strip()
    if scheme.lower() != "bearer" or not value:
        return None, "invalid"
    presented = value.encode()
    found = None
    for secret, name in tokens.items():  # constant-time per comparison; no early exit
        if hmac.compare_digest(secret.encode(), presented):
            found = name
    return (found, "ok") if found else (None, "invalid")


def _route_allowed(policy: CallerPolicy, path: str) -> bool:
    for prefix in policy.routes:
        if prefix == "" or path == prefix or (prefix.endswith("/") and path.startswith(prefix)):
            return True
    return False


def _principal_allowed(settings: AuthSettings, policy: CallerPolicy, claim: str) -> bool:
    if policy.may_assert_owner and settings.owner_id and claim == settings.owner_id:
        return True
    return policy.may_assert_test and settings.allow_test_identities and is_test_identity(claim)


def decide(settings: AuthSettings, method: str, path: str, authorization: str | None, principal_claim: str | None) -> Decision:
    if path in PUBLIC_PATHS and method in ("GET", "HEAD"):
        return Decision(public=True)
    claim = (principal_claim or "").strip() or None
    caller, state = _match_caller(settings.tokens, authorization)
    d = Decision(caller=caller)
    if state == "missing":
        d.violations.append("missing_credential")
    elif state == "invalid":
        d.violations.append("invalid_credential")

    if caller is not None:
        policy = CALLER_POLICIES[caller]
        if policy.disabled:
            d.violations.append("disabled_caller")
        elif not _route_allowed(policy, path):
            d.violations.append("route_not_allowed")
        elif claim is not None:
            if _principal_allowed(settings, policy, claim):
                d.principal = claim
            else:
                d.violations.append("principal_not_allowed")
        elif path in USER_SCOPED_PATHS:
            d.violations.append("principal_missing")
    elif claim is not None:
        # An identity claim with no caller credential: a spoofing attempt, or a
        # caller not yet migrated. Never honoured.
        d.violations.append("principal_without_credential")

    if "disabled_caller" in d.violations:
        d.refuse_status = 401  # refused in every mode (§3.7.4, ID-T9)
    elif d.violations and settings.mode == "enforce":
        if {"missing_credential", "invalid_credential"} & set(d.violations):
            d.refuse_status = 401
        else:
            d.refuse_status = 403
    return d


def describe_identity(settings: AuthSettings, value: str | None) -> str:
    """A log-safe category for an identity value: never a raw unknown ID."""
    if not value:
        return "none"
    if settings.owner_id and value == settings.owner_id:
        return "owner"
    if is_test_identity(value):
        return f"test:{value}" if len(value) <= 40 else "test"
    return "other#" + hashlib.sha256(value.encode()).hexdigest()[:10]


def log_decision(settings: AuthSettings, d: Decision, method: str, path: str, source: str | None, user_agent: str | None, claim: str | None) -> None:
    if d.public:
        return
    record = {
        "mode": settings.mode,
        "outcome": "violation" if d.violations else "ok",
        "violations": d.violations,
        "caller": d.caller or "-",
        "route": f"{method} {path}",
        "source": source or "-",
        "ua": (user_agent or "-")[:60],
        "claim": describe_identity(settings, claim),
        "principal": describe_identity(settings, d.principal),
        "action": ("refused %d" % d.refuse_status) if d.refuse_status else ("allowed (log only)" if d.violations else "allowed"),
    }
    line = "caller_auth " + json.dumps(record, separators=(",", ":"))
    (logger.warning if d.violations else logger.info)(line)


def log_identity_claim(settings: AuthSettings, d: Decision | None, violation: str, claimed: str, used: str, action: str) -> None:
    """Record a body/query identity claim that was NOT used, privacy-safe
    (owner / test:<id> / other#<hash>, never a raw unknown ID)."""
    logger.warning(
        "caller_auth " + json.dumps({
            "mode": settings.mode, "outcome": "violation", "violations": [violation],
            "caller": (d.caller if d else None) or "-", "claim": describe_identity(settings, claimed),
            "principal": describe_identity(settings, d.principal if d else None),
            "used": describe_identity(settings, used), "action": action,
        }, separators=(",", ":"))
    )


def resolve_user_id(settings: AuthSettings, d: Decision | None, claimed: str | None, default: str, where: str) -> str:
    """The identity a user-scoped handler acts for.

    Only a verified principal (an authenticated caller asserting an identity
    its policy allows) can select an identity. A body userId / query user_id
    is never authority: with a verified principal it is ignored (a differing
    one is recorded as {where}_user_id_ignored); without one the request is
    served as the safe test default and any other claim is recorded as
    {where}_user_id_unverified. Under enforce, user-scoped requests without a
    verified principal are refused before reaching here.
    """
    claimed = (claimed or "").strip() or None
    if d is not None and d.principal:
        if claimed and claimed != d.principal:
            log_identity_claim(settings, d, f"{where}_user_id_ignored", claimed, d.principal, "verified principal used")
        return d.principal
    if claimed and claimed != default:
        log_identity_claim(settings, d, f"{where}_user_id_unverified", claimed, default, "test default used")
    return default


def resolve_for_scope(scope: dict, claimed: str | None, default: str, where: str) -> str:
    """resolve_user_id for a request that went through CallerAuthMiddleware."""
    state = scope.get("state") or {}
    settings = state.get("caller_auth_settings")
    decision = state.get("caller_auth")
    if settings is None:  # app built without the middleware: no verified principal exists
        return default
    return resolve_user_id(settings, decision, claimed, default, where)


def log_startup(settings: AuthSettings) -> None:
    logger.info("caller_auth mode=%s callers=%s owner=%s test_identities=%s",
                settings.mode, ",".join(settings.callers) or "none",
                "set" if settings.owner_id else "unset", "allowed" if settings.allow_test_identities else "refused")


class CallerAuthMiddleware:
    """Pure ASGI (not BaseHTTPMiddleware) so streaming responses pass through untouched."""

    def __init__(self, app, settings: AuthSettings):
        self.app = app
        self.settings = settings

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
        method, path = scope["method"], scope["path"]
        claim = headers.get(PRINCIPAL_HEADER)
        d = decide(self.settings, method, path, headers.get("authorization"), claim)
        client = scope.get("client")
        log_decision(self.settings, d, method, path, client[0] if client else None, headers.get("user-agent"), claim)
        state = scope.setdefault("state", {})
        state["caller_auth"] = d
        state["caller_auth_settings"] = self.settings
        if d.refuse_status is not None:
            body = json.dumps({"error": "caller_unauthorized" if d.refuse_status == 401 else "caller_forbidden"}).encode()
            await send({"type": "http.response.start", "status": d.refuse_status,
                        "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
            await send({"type": "http.response.body", "body": body})
            return
        await self.app(scope, receive, send)
