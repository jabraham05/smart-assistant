# WP-ID / ID-0: identity and device authentication contract (for approval)

Status: **specification only, for approval.** No code, schema or deployment
change. WP-ID implementation starts only after you approve this document
(scope review, 2026-12-15). It implements D1 (`docs/memory-programme-scope.md`):
- one immutable owner ID, resolved by the backend;
- clients can't choose user IDs;
- `MEMORY_ACTING_USERS` holds only the owner ID;
- no real-user writes until all clients and the backend agree.

## 1. Current state (verified in the code at origin/main, 2026-12-15)

| component | today | problem against D1 |
|---|---|---|
| chat-ui login (`chat-ui/src/lib/auth.ts`) | one shared password. Token = `expiresAt.HMAC_password(expiresAt)`, 30 days, stateless. Sent as a cookie (browser) or `Authorization: Bearer` (iOS); checked by `chat-ui/src/proxy.ts` | **no identity in the token**; **no per-device revocation** (only changing the password, which logs out everything); browser and iOS indistinguishable |
| iOS (`ios/Amy/Networking/APIClient.swift`) | logs in with the password through chat-ui `/api/auth/login`; keeps the token in the Keychain; talks only to chat-ui's API routes | sends a hard-coded `userId: "admin"` in the chat body |
| chat-ui web (`chat-ui/src/lib/identity.ts`) | the browser picks `userId` from a build-time list in localStorage, default `"test"` | **client-chosen identity** |
| chat-ui `/api/chat` (`app/api/chat/route.ts` → `lib/n8n-client.ts`) | forwards the client's `userId` unchanged to `http://agent-service:3010/webhook` | trusts the client |
| agent-service `POST /webhook` (`agent-service/src/main.py`) | `user_id = body.userId or "test"`. **No authentication of any kind** | **anyone who can reach it can chat, and write memory, as any user** |
| agent-service exposure (`docker-compose.yml`) | published on **all interfaces, port 3010** (verified 2026-12-15, §1a) | **bypasses chat-ui's password entirely from the home Wi-Fi** |
| discord-bot (`discord-bot/src/chat-client.ts`) | posts to the same `/webhook` with `userId` = the Discord user's ID | a third, uncontrolled identity source; not covered by D1's "both clients" |
| agent-service `GET /user-profile?user_id=` (`profile_routes.py`) and chat-ui `/api/amy/user-profile?userId=` | identity from a query parameter | client-chosen identity for reads |
| memory-engine | already per-caller tokens, with the user from `X-Amy-User-Id` only for allow-listed acting users (WP2/WP3) | correct design; `MEMORY_ACTING_USERS` is empty |

### 1a. Who uses host port 3010 (checked 2026-12-15)

| source | finding |
|---|---|
| repo, all file types | **5 developer harnesses** default to `http://localhost:3010/webhook`: `scripts/chat.mjs`, `eval-harness.mjs`, `regression-suite.mjs`, `lookup-questions-test.mjs`, `lookup-questions-test-2.mjs`. Copies are in other worktrees. (An earlier search missed them because it skipped `.mjs` files.) Services and clients (chat-ui, iOS, discord-bot, n8n) use `agent-service:3010` inside Docker |
| AI coding sessions | Claude and Codex session transcripts on this host contain `localhost:3010` calls. Today's only turn since the 20:22 UTC restart was an end-to-end test session (`cp3t1a-e2e-…`) |
| this host, outside the repo | no matches in Documents, Projects, source, tool configuration folders or PowerShell profiles; no scheduled task mentions 3010; no active connection at the time of the check. A full home-directory search timed out, so this covers the likely locations, not every file |
| other machines | **can't be verified from here.** agent-service doesn't log source addresses (no access log), and its logs start at the last restart |
| reachability | Docker listens on 3010 on all interfaces. Windows Firewall allows Docker Desktop inbound on every port **for the Public profile**, and the home **Wi-Fi is classified Public**: other devices on the home Wi-Fi can reach it. Tailscale is classified Private, with no Docker allow rule, so it's most likely blocked from the tailnet (not tested from another device) |

**Consequence.** Fixing the clients isn't enough. As long as `/webhook` is
open and published, D1's "clients cannot choose user IDs" is false. The
contract therefore covers the server side first.

## 2. Principles

1. **Identity is decided by the backend from a credential, never read from
   the request body or query.** A `userId` sent by any client is ignored for
   authorization. Its presence is logged as a deprecation for one release,
   then rejected.
2. **One owner ID.** `AMY_OWNER_ID` is opaque (`owner-<uuid v4>`), generated
   once, recorded in the deployment's configuration, and **immutable**.
   Changing it is a data migration, not a configuration edit.
3. **Credentials identify a device or session, and map to a principal.**
   Today the principal is always the owner. A later multi-user version adds
   rows mapping credentials to other principals, with no change to the
   contract.
4. **Fail closed.** Missing, unknown, expired or revoked credential → 401,
   and nothing reaches memory, Honcho or any tool.
5. **Defence in depth.** agent-service authenticates its callers even though
   it sits behind chat-ui.

## 3. The contract

### 3.1 Credentials (chat-ui is the identity provider)

| | browser (PWA) | iOS app |
|---|---|---|
| obtained by | password login (unchanged UX) | password login in the app (unchanged UX) |
| issued | a **per-session credential**: 32 random bytes, base64url, prefixed `amy_s_` | a **per-device credential**, same format, prefixed `amy_d_`, with the device name the app sends at login |
| stored, client side | httpOnly, SameSite=Lax cookie; `Secure` on HTTPS (existing logic) | iOS Keychain, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` (never synced to iCloud) |
| stored, server side | **only the SHA-256 hash** in a credentials table (§3.4), with principal, kind, device name, created, last used, expiry, revoked | same |
| sent as | cookie | `Authorization: Bearer amy_d_…` |
| lifetime | 30 days from issue (as today) | **90 days of inactivity** (sliding). Each authenticated request after 24 h updates `last_used`; there is no absolute cap while in use |
| revoked by | logout; "revoke" in chat-ui's Devices list; "revoke all"; changing `AMY_AUTH_PASSWORD` | the same, except logout on the device |

The stateless HMAC token is retired. During migration, old tokens are
accepted for one release only, and only for non-memory routes (§5).

**The pairing alternative**, considered and not recommended: a one-time code
shown in the logged-in browser and typed into the app. It avoids typing the
password on the phone, but adds a flow and a code store. The app already
logs in with the password. Revisit if the password ever has to change often.

### 3.2 chat-ui → agent-service (and other internal callers)

- agent-service accepts `/webhook` and every user-scoped route **only from
  authenticated internal callers.**
  - `AGENT_SERVICE_TOKENS="chat-ui:<secret>,discord-bot:<secret>"`, the same
    shape and parsing as memory-engine's `MEMORY_API_TOKENS`.
  - Empty means every request is refused (503), never open.
- The caller asserts the principal in a header, `X-Amy-Principal`, which
  agent-service accepts only within that caller's allow-list:

| caller | may assert | how it decides |
|---|---|---|
| `chat-ui` | `AMY_OWNER_ID` | from the verified credential's principal (§3.1); never from the body |
| `discord-bot` | `AMY_OWNER_ID` **only** for Discord user IDs listed in `DISCORD_OWNER_USER_IDS` | anyone else is refused (no reply, logged). Without the setting, Discord is refused entirely |
| test identities (`test`, `eval-*`) | only when `AMY_ALLOW_TEST_IDENTITIES=1` | off in production; on in staging and evaluation |

- agent-service passes the principal to memory-engine as `X-Amy-User-Id`.
  `MEMORY_ACTING_USERS` is exactly `AMY_OWNER_ID`, plus the test identities
  only where the flag is on. agent-service refuses to start if they disagree
  (ID-T4).
- **Port 3010 is bound to `127.0.0.1` only** (`"127.0.0.1:3010:3010"`), not
  unpublished.
  - The developer harnesses and local AI sessions (§1a) keep working.
  - The home-Wi-Fi exposure closes.
  - Under `enforce`, the harnesses also need a caller token: a
    `dev-harness` caller that may assert test identities only, never the
    owner.
  - Removing the host port entirely is possible later, if the harnesses
    move to `docker exec` or the staging network.

### 3.3 Reads

- agent-service `GET /user-profile` and chat-ui `/api/amy/user-profile` take the principal
  from the credential. The `user_id` / `userId` query parameter is removed.
- Every other chat-ui route that reads user data does the same. WP-ID's
  first task is an inventory of them.

### 3.4 Data (a WP-ID schema change, specified here, not made)

`auth_credentials`, in a **new dedicated `auth` database owned solely by
chat-ui**.
- chat-ui has no database access today (its only data client is the event
  bus), so this adds a Postgres connection, limited to that one database
  and role.
- The ownership rule matches memory-engine's: the owning service is the
  only writer.
- The alternative is to put the table in agent-service's database and
  verify every request through an agent-service call. That adds a network
  hop to every chat-ui route, so it isn't recommended.

Columns:
- `id`;
- `token_sha256` (unique);
- `principal`;
- `kind` (`browser` | `ios`);
- `device_name`;
- `created_at`;
- `last_used_at`;
- `expires_at`;
- `revoked_at`;
- `revoked_reason`.

No raw tokens are ever stored or logged. There is an audit row on issue
and on revoke.

### 3.5 Owner ID and existing data

- `AMY_OWNER_ID` is generated once at WP-ID rollout.
- **Existing `admin` data:**
  - Postgres memory has 0 rows for `admin`; live memory holds test users
    only.
  - Honcho (hosted) may hold an `admin` peer from iOS usage.
  - Decision requested: either **map** it (a one-off rename of the Honcho
    peer to the owner ID, recorded), or **start fresh** under the owner ID,
    leaving `admin` untouched and unused.
  - Nothing is silently merged.
- `"test"` stays a test identity. chat-ui's identity selector is removed;
  the browser no longer chooses.

### 3.6 Transport

Off the home LAN, chat-ui must be reached over TLS (the existing remote-access
plan: Tailscale/HTTPS, `docs/iphone-pwa-implementation-plan.md` §8). Bearer
tokens over plain HTTP are acceptable only on the LAN. This contract doesn't
change networking beyond unpublishing 3010.

## 4. Acceptance tests (extends ID-T1…T6 in the programme scope)

| id | test | how |
|---|---|---|
| ID-T1 | a request whose body or query claims another `userId` is attributed to the credential's principal or refused, never to the claimed ID | chat-ui + agent-service integration |
| ID-T2 | browser and iOS credentials both resolve to the same `AMY_OWNER_ID` | integration, then S |
| ID-T3 | no credential, or an unknown, expired or revoked one → 401; no memory-engine, Honcho or tool call is made (asserted with spies or stubs) | chat-ui + agent-service |
| ID-T4 | agent-service refuses to start if `MEMORY_ACTING_USERS` ≠ {owner} (plus test identities when the flag is on), or if `AGENT_SERVICE_TOKENS` is empty | startup test |
| ID-T5 | test identities can't be asserted when `AMY_ALLOW_TEST_IDENTITIES` is off | agent-service |
| ID-T6 | iOS with a missing, revoked or unknown device token → 401 and no memory touched; revoking in chat-ui takes effect on the next request | integration |
| ID-T7 | `/webhook` without a valid caller token → 401/503, including from inside the Docker network | agent-service |
| ID-T8 | port 3010 accepts only loopback connections: unreachable on the Wi-Fi and Tailscale addresses; `/webhook` refuses a `dev-harness` caller asserting the owner | WP-STG connectivity harness for the token rule; L: a connection attempt from another device on the Wi-Fi |
| ID-T9 | Discord: a listed user ID → owner; any other → refused, with no memory or LLM call | discord-bot + agent-service |
| ID-T10 | no raw token appears in any table or log (grep test over logs from a full test run) | CI |
| ID-T11 | the credentials table stores hashes only; a stolen row can't authenticate | unit |

**S** runs on WP-STG, which needs agent-service and chat-ui added to
staging **without** production LLM-provider or Honcho credentials (a
stubbed model and Honcho). **L** verifies both real clients writing turns
under `AMY_OWNER_ID`, with 0 turns under any client-chosen ID.

## 5. Rollout order (fail closed, each step separately approved)

1. agent-service: caller-token auth plus `X-Amy-Principal`, behind
   `AGENT_SERVICE_AUTH=enforce|log`. Deployed in `log` mode first: it
   records which callers would fail, but changes no behaviour.
2. chat-ui: the credentials table and per-device/session issue. It sends
   its caller token and the principal; it stops forwarding `userId`. Old
   stateless tokens still work, on non-memory routes only.
3. iOS: stop sending `userId`; send a device name at login. Re-login once.
4. discord-bot: its caller token; `DISCORD_OWNER_USER_IDS`.
5. Switch agent-service to `enforce`; give the developer harnesses a
   `dev-harness` caller token; set `MEMORY_ACTING_USERS=<owner>`.
6. Verify ID-T2/T6/T8 live. Only then may WP7's real-user writes start.

**Rollback:** set `AGENT_SERVICE_AUTH=log`. The 127.0.0.1 binding can stay. Credentials
stay valid. No data migration to undo, except the optional Honcho peer
rename (§3.5).

## 6. Out of scope

Accounts, sign-up, roles, OAuth or passkeys, multiple owners, and the
Tailscale/HTTPS setup itself.

## 7. Decisions requested

1. **Approve the contract** (§2–§4): credentials map to a backend-decided
   principal; agent-service authenticates its callers; client `userId` is
   ignored, then rejected.
2. **iOS credential:** per-device token from the existing password login
   (recommended), or a pairing code.
3. **Lifetimes:** browser 30 days fixed; iOS 90 days of inactivity, sliding.
4. **Existing `admin` Honcho data:** map it to the owner ID, or start fresh.
5. **Discord:** include it in WP-ID with an allow-listed owner mapping
   (recommended; otherwise it remains an open, client-chosen identity path),
   or disable Discord until a later package.
6. **Port 3010:** bind it to `127.0.0.1` (recommended, per §1a), or
   unpublish it and move the harnesses. Independently of WP-ID, the
   loopback binding could be applied now, as a separately approved
   production change, to close the Wi-Fi exposure.
7. **Credentials storage:** a dedicated `auth` database owned by chat-ui
   (recommended), or a table in agent-service's database with verification
   through agent-service.
