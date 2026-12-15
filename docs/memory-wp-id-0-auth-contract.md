# WP-ID / ID-0: identity and device authentication contract (for approval)

Status: **specification only; revision 2 (2026-12-15).** Your decisions on
§7 and the seven required changes are applied (§3.7, §4, §5, §8). It is
awaiting your approval as implementation-ready. No code, schema or
deployment change. WP-ID implementation starts only after you approve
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
| lifetime | 30 days from issue, fixed (as today); then log in again | **90 days of inactivity** (sliding) **and a 180-day absolute maximum** from the original login. Rotation (§3.7.5) does not extend it. After either limit: log in again |
| revoked by | logout; "revoke" in chat-ui's Devices list; "revoke all"; changing `AMY_AUTH_PASSWORD` | the same, except logout on the device |

The stateless HMAC token is retired. During migration it authorizes almost
nothing: exactly two routes, listed in §3.7.3.

**Pairing code: rejected (decision 2).** The app already logs in with the
password and keeps the credential in the Keychain. A pairing flow would add a
workflow without solving a problem the current login has.

### 3.2 chat-ui → agent-service (and other internal callers)

- agent-service accepts `/webhook` and every user-scoped route **only from
  authenticated internal callers.**
  - `AGENT_SERVICE_TOKENS="chat-ui:<secret>,dev-harness:<secret>"`, the
    same shape and parsing as memory-engine's `MEMORY_API_TOKENS`.
    **No `discord-bot` entry** while Discord is disabled (§3.7.4).
  - Empty means every request is refused (503), never open.
- The caller asserts the principal in a header, `X-Amy-Principal`, which
  agent-service accepts only within that caller's allow-list:

| caller | may assert | how it decides |
|---|---|---|
| `chat-ui` | `AMY_OWNER_ID` | from the verified credential's principal (§3.1); never from the body |
| `discord-bot` | **nothing: disabled for the initial rollout** (decision 5, §3.7.4) | any request presenting a `discord-bot` caller is refused. agent-service won't start if a `discord-bot` token is configured while `AMY_DISCORD_ENABLED` is unset |
| `dev-harness` | test identities only, never `AMY_OWNER_ID` | the developer scripts (§1a), running inside the Docker network (§3.7.7) |
| test identities (`test`, `eval-*`) | only when `AMY_ALLOW_TEST_IDENTITIES=1` | off in production; on in staging and evaluation |

- agent-service passes the principal to memory-engine as `X-Amy-User-Id`.
  `MEMORY_ACTING_USERS` is exactly `AMY_OWNER_ID`, plus the test identities
  only where the flag is on. agent-service refuses to start if they disagree
  (ID-T4).
- **Host port 3010 is removed.** This is a required security step, not
  cleanup (required change 7, §3.7.7). A loopback-only binding was
  considered and rejected: it would leave the unauthenticated endpoint open
  to every local process.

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
- **chat-ui connects with a restricted role, `amy_auth`:**
  - it is the owner of the `auth` database and nothing else;
  - it has no `CONNECT` on any other database;
  - no other service's role has `CONNECT` on `auth`.

  agent-service and every other service can neither read nor write
  credentials (decision 7).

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
- `revoked_reason`;
- `family_id`, `family_issued_at`: the original login. Rotation keeps them,
  and the 180-day cap counts from `family_issued_at`;
- `rotated_from`.

`auth_login_attempts` (source address, window, failures, `next_allowed_at`)
holds login-abuse state (§3.7.2). `auth_meta` holds a password fingerprint
(§3.7.5).

No raw tokens are ever stored or logged. There is an audit row on issue
and on revoke.

### 3.5 Owner ID and existing data

- `AMY_OWNER_ID` is generated once at WP-ID rollout.
- **Existing `admin` data:**
  - Postgres memory has 0 rows for `admin`; live memory holds test users
    only.
  - Honcho (hosted) may hold an `admin` peer from iOS usage.
  - **Decision 4: map it to the owner ID, but only after verifying it.**
    It is a one-time, audited migration.
  - **Verify first.** Produce a read-only summary of the `admin` peer: session
    count, date range, session IDs, and whether they match this
    installation's own session records (e.g. iOS's `amy-main`). The summary
    contains no message content. You review it, and the migration runs only
    on your approval.
  - **Back up first.** Export everything about the peer (peer card,
    sessions, messages, metadata) to `C:\Users\jaabr\amy-backups\`, and
    record its sha256.
  - **Migrate.**
    - Rename the peer if Honcho supports that. Otherwise, copy it into the
      owner's peer and mark `admin` as retired, without deleting it.
    - Verify with count parity (sessions, messages) between source and
      target.
    - Write an audit record: who approved, when, the backup hash and the
      counts.
  - If the peer doesn't match this installation, nothing is migrated, and
    you decide again.
  - Nothing is silently merged or discarded.
- `"test"` stays a test identity. chat-ui's identity selector is removed;
  the browser no longer chooses.

### 3.6 Transport

Off the home LAN, chat-ui must be reached over TLS (the existing remote-access
plan: Tailscale/HTTPS, `docs/iphone-pwa-implementation-plan.md` §8). Bearer
tokens over plain HTTP are acceptable only on the LAN. This contract doesn't
change networking beyond removing host port 3010.

### 3.7 Security requirements (review of 2026-12-15, required before implementation)

**3.7.1 CSRF.** SameSite=Lax is not the whole defence.
- For every state-changing request (`POST`, `PUT`, `PATCH`, `DELETE`)
  authenticated **by cookie**, chat-ui requires both:
  1. **Origin validation.** `Origin` must equal one of `AMY_PUBLIC_ORIGINS`
     (configured, exact match). If `Origin` is absent, a same-origin
     `Referer` is required. If both are absent, the request is rejected.
  2. **A CSRF token (signed double-submit).**
     - At login, chat-ui sets a non-httpOnly `amy_csrf` cookie: random
       data, bound to the credential by an HMAC over the credential ID.
     - The PWA sends it back in `X-CSRF-Token`.
     - The server checks that header, cookie and binding all agree.
- **Login itself** checks Origin, against login CSRF.
- **Bearer-token requests** (iOS) are exempt from the CSRF token, since a
  bearer token isn't an ambient credential. If a request carries both a
  bearer token and a cookie, the bearer token is used and the cookie is
  ignored.
- **`GET`, `HEAD` and `OPTIONS` must not change state.** WP-ID's route
  inventory confirms this, and any route that violates it is fixed or moved
  to `POST`.

**3.7.2 Login abuse.** `POST /api/auth/login` issues credentials, so it is a
security boundary.
- **Per source address:**
  - after 5 failures within 15 minutes, a bounded exponential backoff:
    1 s, 2 s, 4 s … capped at 15 minutes;
  - the response is `429` with `Retry-After`.
- **Globally:** failures beyond 30 per hour add a fixed delay to every
  attempt. This is a slowdown, **not a lockout**, so an attacker can't lock
  the owner out.
- Counters live in `auth_login_attempts`, so they survive restarts.
- A success resets that address's counter.
- Every failure is audited, without the submitted password.
- Responses don't distinguish failure reasons.

**3.7.3 Legacy stateless tokens.** From the moment chat-ui's new credentials
deploy (rollout step 3), an old `expiresAt.HMAC` token authorizes **exactly
two things**:
- `POST /api/auth/logout`: clears the cookie;
- rendering `/login`: so the browser lands on login, not on an error page.

Everything else gets `401 {"error":"reauth_required"}`. That includes
chat, memory, profile, sessions, home, projects, todos, goals, display,
proposals and every other user-scoped route. The existing iOS app already
handles `401` as "log in again". There is no grace period for data access.

**3.7.4 Discord disabled.**
- For the initial WP-ID rollout, discord-bot isn't started in production
  (moved to a non-default compose profile). Its code and configuration stay
  in the repo, so it can be recovered.
- agent-service refuses any `discord-bot` caller, and refuses to start if a
  `discord-bot` token is present while `AMY_DISCORD_ENABLED` is unset.
- **Re-enabling it is its own approved change, with its own tests:** the
  bot must validate the Discord user from the gateway event's author (the
  Discord API), never from a request field, before asserting the owner. Its
  ownership tests must pass on staging first.

**3.7.5 Credential lifecycle.**
- **Rotation (iOS).**
  - When a device credential is older than 30 days, the app calls
    `POST /api/auth/rotate`.
  - One transaction issues a new credential (same `family_id` and
    `family_issued_at`, `rotated_from` = the old ID) and revokes the old
    one.
  - The response carries the new token only. A lost response means the app
    must log in again; the old token is never kept valid.
  - Rotation never extends the 180-day family cap.
- **Browser:** no rotation. 30 days fixed, then log in again.
- **Logout** revokes the presented credential server-side, not just
  client-side. Re-using it afterwards gets `401`.
- **Revocation** (Devices list, "revoke all", logout) is checked against the
  database **on every request**. There is no positive-result cache, so it
  takes effect on the next request.
- **Password change:**
  - At startup, chat-ui compares a fingerprint of `AMY_AUTH_PASSWORD` with
    the one stored in `auth_meta`.
  - If they differ, it revokes every credential (reason
    `password_changed`) before serving.
- **Auth database unavailable: fail closed.**
  - Every authenticated route returns `503`, and login returns `503`.
  - There is no fallback to legacy tokens, to a cache, or to "allow".
  - `/api/health` reports `auth: down`.

**3.7.6 iOS expiry:** 90 days of inactivity **and** a 180-day absolute
maximum per credential family (§3.1, §3.7.5).

**3.7.7 Host port 3010 removed (required).**
- `ports: "3010:3010"` is deleted from agent-service.
- The developer scripts (§1a) move inside the Docker network:
  - a small `amy-dev-harness` image, built from `scripts/` through a build
    context (so it works from worktrees too, see `docs/staging.md`);
  - run with `docker compose run --rm dev-harness <script>` on
    `assistant-net`, with `AGENT_URL=http://agent-service:3010/webhook` and
    the `dev-harness` caller token, which allows test identities only.
- It is a rollout step of its own (§5, step 1), done **before** any auth
  change, because the exposure exists today.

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
| ID-T8 | **host port 3010 is gone**: no listener on 3010 on any host interface; the developer scripts run successfully through `dev-harness` on the internal network; `/webhook` refuses a `dev-harness` caller asserting the owner | the WP-STG harness for the token rule; L: `Get-NetTCPConnection -LocalPort 3010` is empty, plus a connection attempt from another device on the Wi-Fi |
| ID-T9 | **Discord disabled**: a request presenting a `discord-bot` caller token → 401; agent-service refuses to start with a `discord-bot` token while `AMY_DISCORD_ENABLED` is unset; discord-bot doesn't start under production's default profiles | agent-service + compose config test |
| ID-T10 | no raw token appears in any table or log (grep test over logs from a full test run) | CI |
| ID-T11 | the credentials table stores hashes only; a stolen row can't authenticate | unit |
| ID-T12 | **CSRF**: a cookie-authenticated `POST` with a foreign or missing `Origin` (and no same-origin `Referer`) → 403; with a missing or mismatched `X-CSRF-Token` → 403; a token bound to another credential → 403; login from a foreign Origin → 403; bearer-token `POST` unaffected; a request with bearer and a foreign cookie uses the bearer | chat-ui integration |
| ID-T13 | **login abuse**: the 6th failure from one address within 15 min → 429 with `Retry-After`; the delay grows and caps at 15 min; another address is unaffected; global slowdown applies above 30/h with no lockout; counters survive a restart; success resets; the password is never logged | chat-ui integration with a fake clock |
| ID-T14 | **legacy tokens**: across the full route inventory, a valid old-format token gets `401 reauth_required` on every route except `POST /api/auth/logout` and `/login` | chat-ui, generated from the route inventory |
| ID-T15 | **auth database down**: every authenticated route and login → 503; no legacy, cached or open fallback; `/api/health` shows `auth: down` | chat-ui with the database stopped (staging) |
| ID-T16 | **iOS lifetimes**: unused for 90 days → 401; used daily → still 401 at day 180 + 1 from the family's first login, including across rotations | unit with a fake clock |
| ID-T17 | **lifecycle**: logout then re-use → 401; rotate → the old token is 401 immediately and the new one is valid; revoke in the Devices list → the next request is 401; changing the password → every credential is 401 after restart | chat-ui integration |
| ID-T18 | **restricted role**: `amy_auth` can't connect to any other database; no other service's role can connect to `auth` | staging, SQL |

**S** runs on WP-STG, which needs agent-service and chat-ui added to
staging **without** production LLM-provider or Honcho credentials (a
stubbed model and Honcho). **L** verifies both real clients writing turns
under `AMY_OWNER_ID`, with 0 turns under any client-chosen ID.

## 5. Rollout order (fail closed, each step separately approved)

1. **Remove host port 3010.**
   - The `amy-dev-harness` runner comes first, so the developer scripts keep
     working inside the Docker network.
   - Then the port is deleted.
   - Verify ID-T8's listener check live.
   - This closes today's Wi-Fi exposure independently of the rest.
2. **Disable Discord** (§3.7.4).
3. **chat-ui credentials:**
   - the `auth` database and `amy_auth` role;
   - per-device and per-session credentials;
   - CSRF, login limits and the lifecycle rules;
   - legacy tokens limited to logout and `/login` (§3.7.3).

   chat-ui stops forwarding `userId`. Everyone logs in again once.
4. **agent-service caller auth** plus `X-Amy-Principal`, behind
   `AGENT_SERVICE_AUTH=enforce|log`. Deployed in `log` mode first: it
   records which callers would fail, but changes no behaviour. chat-ui and
   dev-harness get their caller tokens.
5. **iOS:** stop sending `userId`; send a device name at login; rotation.
6. **Switch agent-service to `enforce`**; set `MEMORY_ACTING_USERS=<owner>`.
7. **The `admin` Honcho migration** (§3.5), only after your approval of the
   verification summary.
8. **Verify ID-T2/T6/T8/T15 live.** Only then may WP7's real-user writes
   start.

**Rollback:**
- Set `AGENT_SERVICE_AUTH=log`. Credentials stay valid.
- Host port 3010 is **not** republished; it was removed as a security fix.
- The Honcho migration is reversible from its backup.

## 6. Out of scope

Accounts, sign-up, roles, OAuth or passkeys, multiple owners, and the
Tailscale/HTTPS setup itself.

## 7. Decisions (resolved 2026-12-15; see §8)

## 8. Review record (2026-12-15)

| # | decision | applied in |
|---|---|---|
| 1 | contract approved, with required clarifications | §3.7, §4 ID-T12…T18 |
| 2 | iOS: per-device token from the existing password login; no pairing | §3.1 |
| 3 | browser 30 days; iOS 90 days of inactivity **plus a 180-day absolute maximum**, then log in again | §3.1, §3.7.5, ID-T16 |
| 4 | map `admin` to the owner ID **only after verifying** it is this installation's data; audited one-time migration with a backup; nothing silently merged or discarded | §3.5, §5 step 7 |
| 5 | Discord **disabled** for the initial rollout; recoverable; re-enabling it needs its own authentication and ownership tests | §3.2, §3.7.4, ID-T9 |
| 6 | external use of port 3010 **not confirmed**. Note: revision 1a86be4f had already found 5 in-repo host-port consumers (the developer scripts, §1a); use from other machines remains unverifiable | §1a |
| 7 | a dedicated `auth` database owned by chat-ui, with a restricted role; no other service reads or writes credentials | §3.4, ID-T18 |

**Required changes applied:**
- CSRF (§3.7.1);
- login abuse (§3.7.2);
- legacy tokens limited to logout and `/login` (§3.7.3);
- the Discord boundary (§3.7.4);
- the lifecycle: rotation, logout, revocation, password change and
  auth-database outage (§3.7.5);
- the iOS 180-day cap (§3.7.6);
- **removal of host port 3010 as a required first step** (§3.7.7, §5 step 1).

That last item supersedes the loopback recommendation of 1a86be4f.
