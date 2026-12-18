# ID-0 step 4: agent-service caller inventory

The first deliverable of rollout step 4 (`docs/memory-wp-id-0-auth-contract.md`
rev 3, §3.2, §5 step 4). Decision 9 makes a **complete** inventory a gate before
enforcement (step 6). This is the inventory from code and configuration.
`log` mode, once deployed, completes it from real traffic: every request to
agent-service is logged with its caller, or flagged if it has none.

Prepared 2026-12-18 from `main` at `3974a394`.

## How it was gathered

| source | method | result |
|---|---|---|
| repository code | every non-doc reference to `agent-service:3010`, `AGENT_SERVICE_URL`, `AGENT_URL`, `N8N_WEBHOOK_URL`, `N8N_CHAT_WEBHOOK_URL`, `:3010` (TS, JS, Python, Swift, shell, compose) | the callers below |
| production compose | every service's environment | 4 services point at agent-service; one of them (discord-bot) is disabled |
| production n8n | read-only query of all 18 workflow definitions (12 active) for `agent-service` or `:3010` | **none**. n8n no longer calls agent-service |
| host access | port 3010 has been unpublished since step 1 (#142) | no path from the host, the LAN or Tailscale |
| live connections | snapshot of established TCP connections into agent-service:3010, mapped to container IPs | none open at that moment. A snapshot can't show short-lived callers, which is why `log` mode follows |

**Limits.** agent-service writes no access log, and its logs start at its last
restart, so historical callers can't be listed. The inventory is complete only
for code in this repository and the running configuration. Anything else (a
process on another machine inside the Docker network, an ad-hoc `docker exec`)
shows up in `log` mode as `missing_credential` with its source address.

## agent-service's HTTP surface

| route | user-scoped | used by |
|---|---|---|
| `POST /webhook` | **yes**: the turn's identity | chat-ui, dev-harness (and discord-bot, disabled) |
| `GET /user-profile` | **yes**: the peer cards of `user_id` | chat-ui |
| `GET /persona` | no | chat-ui |
| `/growth/*` (24 routes: opportunities, proposals, persona proposal, teaching sessions, research requests, skills, history…) | no. No route takes a user id; the Growth engine's own writes use the turn's identity inside agent-service | chat-ui, skills-mcp |
| `GET /`, `/docs`, `/redoc`, `/openapi.json` | no: health and API docs | event-bus (health probe), staging readiness probes |

## Callers

| # | caller | identity (caller name) | purpose | network path | routes | can authenticate | identity propagation | status |
|---|---|---|---|---|---|---|---|---|
| 1 | **chat-ui** | `chat-ui` | the web/PWA and iOS backend: chat turns, profile, persona, Growth dashboard | assistant-net, `http://agent-service:3010` (server side only; browsers and the iOS app never reach agent-service) | `/webhook`, `/user-profile`, `/persona`, `/growth/*` | **yes**: server-side Node, env-configured (`lib/n8n-client.ts`, `profile-client.ts`, `growth-client.ts`) | **required.** Sends the step 3 verified credential's principal (`AMY_OWNER_ID=user`) as `X-Amy-Principal`; a client-supplied `userId` is already ignored (step 3) | **active**: the main caller |
| 2 | **dev-harness** | `dev-harness` | developer and evaluation scripts: `chat.mjs`, `eval-harness.mjs`, `regression-suite.mjs`, `lookup-questions-test{,-2}.mjs` | `docker compose --profile dev run --rm dev-harness …` on assistant-net, `AGENT_URL=http://agent-service:3010/webhook` (step 1) | `/webhook` | **yes**: env-configured scripts | **test identities only** (`test`, `eval-*`, as the contract defines them), never the owner (contract §3.2, ID-T8). `chat.mjs` asserts its `--user`/`AMY_USER_ID` (default `test`); the other four send no `userId`, so they get `test` | **active, on demand** |
| 3 | **skills-mcp** | `skills-mcp` (**new**: not in contract §3.2's table) | Growth tools Amy calls during a turn: `growth_review` (list/approve/reject proposals, persona proposal), `teaching_session_manage`, `growth_research_request` | assistant-net, `http://agent-service:3010` (`skills-mcp/src/lib/growth-client.ts`, `tools/growth-research-request.ts`) | `/growth/*` only | **yes**: server-side Node | **none needed**: the routes aren't user-scoped. It may assert no principal | **active**, inside turns. agent-service calls skills-mcp, which calls agent-service back |
| 4 | **event-bus** display health probe | none (public) | Amy's Display "system health" tile pings agent-service | assistant-net, `GET http://agent-service:3010/` (`event-bus/src/display/views.ts`) | `GET /` | not needed | none | **active**: periodic, public path, not checked |
| 5 | **discord-bot** | `discord-bot` | Discord DM bridge | would be assistant-net, `N8N_CHAT_WEBHOOK_URL` | `/webhook` | — | **refused**: disabled by step 2 (`profiles: ["discord"]`, startup boundary) | **disabled**: logged as `disabled_caller` if it appears |
| 6 | **staging probes** (WP-STG only) | `dev-harness` / public | readiness (`/docs`) and the stream checks in `staging/` | staging-net only | `/docs`, `/webhook` | yes | test identities | staging only, never production |

**Not callers** (checked):
- **The browser PWA and the iOS app** talk to chat-ui only. The iOS app's
  `APIClient` base URL is chat-ui.
- **The Pi display** reads chat-ui's `/display`. Only event-bus's probe
  touches agent-service.
- **n8n:** no workflow references agent-service.
- **coding-orchestrator, knowledge-engine, memory-engine, graphiti-service,
  homeassistant, openhands-runner, sandbox-runner and scrapling-service:**
  none calls agent-service. agent-service calls several of them.
- **Scripts outside dev-harness** (`reset-everything.mjs`,
  `set-peer-cards.mjs`, memory-engine evaluation) talk to databases, Honcho or
  memory-engine directly, never to agent-service.

## Unexpected or unidentified callers

None found in code or configuration. In `log` mode, any request without a
valid caller credential is recorded as `missing_credential`, `invalid_credential`
or `disabled_caller`, with its source address and User-Agent. These records are
the evidence decision 9 needs before enforcement: a period of `log` mode with
zero unexplained records.

## Caller policy (what each caller may do)

| caller | routes | may assert (`X-Amy-Principal`) |
|---|---|---|
| `chat-ui` | all | `AMY_OWNER_ID`; test identities only when `AMY_ALLOW_TEST_IDENTITIES=1` |
| `dev-harness` | `/webhook` | test identities only, and only when `AMY_ALLOW_TEST_IDENTITIES=1`; never the owner |
| `skills-mcp` | `/growth/*` | nothing |
| `discord-bot` | none: disabled (§3.7.4) | nothing |
| (no credential) | public paths only: `GET /`, `/docs`, `/redoc`, `/openapi.json` | nothing |

Adding a caller is a code change (`agent-service/src/caller_auth.py`), not an
environment edit, the same rule memory-engine follows.

## Open points for review

1. **skills-mcp is a caller the contract didn't list.** It is added here with
   the narrowest policy (`/growth/*`, no principal). Rev 3's table should gain
   this row when the contract is next revised.
2. **`AMY_ALLOW_TEST_IDENTITIES` in production.** With the flag off, as the
   contract specifies for production, dev-harness can't assert even `test`
   under enforcement. That would make the developer scripts unusable against
   production. In `log` mode it is only recorded. Decide before step 6: either
   turn the flag on in production, or accept that the scripts run only in
   staging. Only `test` itself is kept from writing (`is_test_user`).
   `eval-*` identities do write (Honcho already holds several `test-user-*`
   peers from earlier runs), so if the flag is on in production, those
   writes are real.

## Implementation (step 4, `log` mode)

| piece | where |
|---|---|
| caller policy, credential check, decision, log record | `agent-service/src/caller_auth.py` (`CALLER_POLICIES`, `decide`, `CallerAuthMiddleware`, a pure ASGI middleware, so streaming passes through untouched) |
| identity used by `/webhook` and `/user-profile` | `caller_auth.resolve_for_scope`: a verified principal wins over the body/query value, and a conflict is logged as `body_user_id_ignored` / `query_user_id_ignored`. Without one, the existing behaviour is kept (log mode) |
| chat-ui | `src/lib/agent-service-auth.ts`: `Authorization: Bearer $AGENT_SERVICE_TOKEN`, and `X-Amy-Principal` = the step 3 verified principal, on `/webhook` and `/user-profile`. Every other agent-service call gets the credential only |
| skills-mcp | `src/lib/growth-client.ts` `agentServiceHeaders(config)` on all 12 `/growth/*` calls and `growth-research-request.ts`. No principal |
| dev-harness scripts | `chat.mjs` (principal = its `--user`, default `test`), `eval-harness`, `regression-suite`, `lookup-questions-test{,-2}` (principal `test`) |
| configuration | agent-service: `AGENT_SERVICE_TOKENS` (built in compose from `AGENT_SERVICE_TOKEN_{CHAT_UI,DEV_HARNESS,SKILLS_MCP}`), `AGENT_SERVICE_AUTH` (default `log`), `AMY_OWNER_ID`, `AMY_ALLOW_TEST_IDENTITIES`. Each caller gets only its own `AGENT_SERVICE_TOKEN` |

**What log mode does with each request:**
- **Public paths** (`GET`/`HEAD` on `/`, `/docs`, `/redoc` and `/openapi.json`): no check, no record.
- **Everything else:** one `caller_auth {json}` line with mode, outcome, violations, caller name, route, source address, User-Agent (cut to 60 characters), claim, principal and action. INFO if clean, WARNING if there are violations.
- **Violation classes:**
  - `missing_credential` and `invalid_credential`;
  - `disabled_caller`;
  - `route_not_allowed`;
  - `principal_not_allowed`, `principal_missing` and `principal_without_credential`;
  - `body_user_id_ignored` and `query_user_id_ignored`.
- **Blocking:** in `log` mode nothing is blocked except a disabled caller (discord-bot, refused in every mode, §3.7.4). `enforce` (401 for credential failures, 403 for policy failures) is implemented and unit-tested, and is not enabled anywhere.
- **No secrets in the log:**
  - credentials are never logged, only the matched caller's name;
  - identities appear as `owner`, `test:<id>` or `other#<sha256 prefix>`, never as a raw unknown ID;
  - config warnings name the caller, never the secret.

**Unchanged:**
- retry and safety-net behaviour (the middleware runs before the handler and never touches the stream);
- the frozen Evidence Registry;
- the step 2 Discord startup boundary.
