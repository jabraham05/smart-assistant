# ID-0 step 3: chat-ui credentials (implementation notes)

Implements rollout step 3 of `docs/memory-wp-id-0-auth-contract.md` (PR #139,
rev 2): §3.1 credentials, §3.4 storage, §3.7.1 CSRF, §3.7.2 login abuse,
§3.7.3 legacy tokens, §3.7.5 lifecycle, §3.7.6 iOS expiry. agent-service is
unchanged (step 4); the iOS app is unchanged (step 5).

## What changed

| area | change |
|---|---|
| `postgres/init/41-create-auth-db.sql` | `auth` database owned by a new restricted role `amy_auth` (no superuser, createdb, createrole, replication); `REVOKE CONNECT ... FROM PUBLIC` on every database, so `amy_auth` reaches only `auth`. Tables: `auth_credentials`, `auth_login_attempts`, `auth_meta`, `auth_audit`. Applied once, by hand, as superuser |
| `chat-ui/src/lib/authn/` | tokens, policy (lifetimes, backoff), CSRF, password fingerprint, store (Postgres + in-memory for tests), service (login, authenticate, rotate, logout, devices), runtime wiring |
| `chat-ui/src/proxy.ts` | every request authenticated against the auth database (no positive cache); 503 if it is unreachable; legacy tokens limited to logout + `/login`; CSRF on cookie-authenticated mutations; verified principal passed to routes in internal headers (client copies stripped) |
| routes | `login` (browser: cookie only; native: token in body), `logout` (revokes), `rotate` (iOS), `devices` (+ revoke, revoke-all), `health` (`auth: up/down`); `chat` and `amy/user-profile` use the verified principal |
| UI | identity picker and `lib/identity.ts` removed; `AuthFetch` adds `X-CSRF-Token` to same-origin mutations and sends 401s to `/login`; `/devices` page; login page shows rate-limit / unavailable messages |
| compose | chat-ui gets `AMY_OWNER_ID`, `AMY_PUBLIC_ORIGINS`, `AUTH_DB_*`, `depends_on: postgres`; `NEXT_PUBLIC_AMY_USER_IDS` removed |

## Deviations from the contract (for review)

1. **The `auth` database is not isolated from the shared superuser.** The
   contract's intent is that no other service's role can read `auth`.
   Production Postgres has one role, `assistant`, a superuser used by every
   service (n8n included); a superuser bypasses `CONNECT` privileges. What
   holds: `amy_auth` reaches only `auth`, and `auth` stores only SHA-256
   hashes, a salted scrypt password fingerprint and the CSRF signing
   secret. A database read gives no usable credential, but it does give the
   CSRF secret (useful only together with a stolen session cookie). Fixing
   this means per-service roles for every service, a separate work package.
2. **The per-address login limit trusts `X-Forwarded-For`.** chat-ui has no
   trusted reverse proxy, and Next.js keeps a client-sent
   `X-Forwarded-For` (it fills it from the socket only when absent), so a
   client can choose its own "address". The per-address backoff stops a
   naive guesser; the global slowdown (above 30 failures/hour every attempt
   waits 2 s, never a lockout) is the real backstop. Password strength is
   what bounds an attacker. Staging confirms both behaviours.
3. **Interim iOS detection.** Until the app changes (step 5) it sends no
   `deviceName`. A login with no `Origin` header is treated as native:
   `ios` credential, token in the body, named "iOS app". A browser always
   sends `Origin` on a `POST`, so it can't obtain a body token.
4. **The CSRF secret lives in `auth_meta`** (generated at first start), not
   in a new environment variable, so there is nothing new to provision.

## Deploy order (not deployed; each step separately approved)

Decided 2026-12-15: the owner-ID migration happens **before** this deploys,
so the first login under step 3 lands on the migrated Honcho peer.

1. Read-only verification summary of the Honcho `admin` peer (review).
2. Hashed backup of that peer (approval).
3. Copy/rename `admin` → the new `AMY_OWNER_ID`, with count parity (approval).
4. Deploy step 3 (approval):
   - generate `AUTH_DB_PASSWORD`; set `AMY_OWNER_ID` and
     `AMY_PUBLIC_ORIGINS` (exact origins the PWA is opened from, e.g. the
     Tailscale HTTPS name and `http://localhost:3000`) in `.env`;
   - apply `41-create-auth-db.sql` once:
     `docker compose exec -T postgres psql -U assistant -d postgres -v amy_auth_password="$AUTH_DB_PASSWORD" -f - < postgres/init/41-create-auth-db.sql`;
   - rebuild and recreate chat-ui only (`--no-deps`);
   - every browser and the iOS app log in once (legacy tokens get
     `reauth_required`).

Rollback: recreate chat-ui from the previous image. The `auth` database
can stay (nothing else reads it); legacy tokens issued before the deploy
are still valid for the old image.

## Evidence

- Unit: `chat-ui/src/lib/authn/authn.test.ts` (fake clock, in-memory store).
- Staging: `bash scripts/staging.sh id0-step3`. That runs the real
  migration, the production chat-ui Dockerfile, and `webhook-echo` in place of
  agent-service. The checks are in `staging/auth-check.mjs`, and the
  legacy-token check covers every API route in the source tree.
