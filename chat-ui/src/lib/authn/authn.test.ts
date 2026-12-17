// ID-0 step 3 unit tests (docs/memory-wp-id-0-auth-contract.md §6): fake
// clock + in-memory store. HTTP-level behaviour (proxy, CSRF over the wire,
// legacy route inventory, DB down) is exercised against a real build and the
// real Postgres store in staging (staging/auth-check.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { looksLikeLegacyToken } from "../auth.js";
import { checkOrigin, makeCsrfToken, parseAllowedOrigins, verifyCsrf } from "./csrf.js";
import { fingerprintMatches, passwordFingerprint } from "./password.js";
import { IOS_FAMILY_MAX_MS, IOS_IDLE_MS, BROWSER_TTL_MS, backoffSeconds, GLOBAL_SOURCE } from "./policy.js";
import {
  authenticate, configFromEnv, listDevices, login, logout, revokeAllDevices, revokeDevice, rotate, shouldRotate, startup,
  type AuthConfig, type LoginInput,
} from "./service.js";
import { MemoryAuthStore } from "./store.js";
import { hashToken, newToken, tokenKind } from "./tokens.js";

const PASSWORD = "placeholder-password";
process.env.AMY_AUTH_PASSWORD = PASSWORD;
const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-01-01T00:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const cfg: AuthConfig = { ownerId: "owner-placeholder", allowedOrigins: ["https://amy.example"] };
const SECRET = "test-csrf-secret";

function input(over: Partial<LoginInput> = {}): LoginInput {
  return { password: PASSWORD, source: "10.0.0.1", credentialKind: "browser", deviceName: null, csrfSecret: SECRET, ...over };
}
async function issue(store: MemoryAuthStore, kind: "browser" | "ios", now = T0) {
  const r = await login(store, cfg, input({ credentialKind: kind, deviceName: kind === "ios" ? "Test phone" : null }), now);
  assert.equal(r.kind, "ok");
  return r as Extract<typeof r, { kind: "ok" }>;
}

// ---- tokens / storage ----
test("tokens: prefixed, 32 random bytes, only the hash is stored", async () => {
  const store = new MemoryAuthStore();
  const { token, credential } = await issue(store, "browser");
  assert.match(token, /^amy_s_[A-Za-z0-9_-]{43}$/);
  assert.equal(tokenKind(token), "browser");
  assert.equal(tokenKind(newToken("ios").token), "ios");
  const stored = store.creds.get(credential.id)!;
  assert.equal(stored.hash, hashToken(token).toString("hex"));
  assert.ok(!JSON.stringify([...store.creds.values()]).includes(token), "raw token never stored");
  assert.ok(!JSON.stringify(store.audits).includes(token), "raw token never audited");
});

test("ID-T1 (unit): credential principal is the configured owner, never input", async () => {
  const store = new MemoryAuthStore();
  const { credential } = await issue(store, "browser");
  assert.equal(credential.principal, "owner-placeholder");
});

test("config fails closed without owner, origins or password", () => {
  assert.throws(() => configFromEnv({ AMY_PUBLIC_ORIGINS: "https://a", AMY_AUTH_PASSWORD: "x" }), /AMY_OWNER_ID/);
  assert.throws(() => configFromEnv({ AMY_OWNER_ID: "o", AMY_AUTH_PASSWORD: "x" }), /AMY_PUBLIC_ORIGINS/);
  assert.throws(() => configFromEnv({ AMY_OWNER_ID: "o", AMY_PUBLIC_ORIGINS: "https://a" }), /AMY_AUTH_PASSWORD/);
  assert.deepEqual(configFromEnv({ AMY_OWNER_ID: " o ", AMY_PUBLIC_ORIGINS: "https://a/, http://b", AMY_AUTH_PASSWORD: "x" }),
    { ownerId: "o", allowedOrigins: ["https://a", "http://b"] });
});

test("authenticate: unknown, malformed and kind-mismatched tokens are invalid", async () => {
  const store = new MemoryAuthStore();
  const { token } = await issue(store, "browser");
  assert.equal((await authenticate(store, undefined, T0)).status, "none");
  assert.equal((await authenticate(store, "garbage", T0)).status, "invalid");
  assert.equal((await authenticate(store, newToken("browser").token, T0)).status, "invalid");
  assert.equal((await authenticate(store, "amy_d_" + token.slice(6), T0)).status, "invalid");
  assert.equal((await authenticate(store, token, T0)).status, "ok");
});

// ---- ID-T12 (unit half): CSRF ----
test("ID-T12: origin must match exactly; missing Origin needs a same-origin Referer", () => {
  const allowed = parseAllowedOrigins("https://amy.example");
  assert.equal(checkOrigin("https://amy.example", null, allowed), "ok");
  assert.equal(checkOrigin("https://amy.example.evil", null, allowed), "foreign");
  assert.equal(checkOrigin("http://amy.example", null, allowed), "foreign");
  assert.equal(checkOrigin("null", null, allowed), "foreign");
  assert.equal(checkOrigin(null, "https://amy.example/chat?x=1", allowed), "ok");
  assert.equal(checkOrigin(null, "https://evil.example/amy.example", allowed), "foreign");
  assert.equal(checkOrigin(null, null, allowed), "missing");
});

test("ID-T12: CSRF token is bound to the credential and must match the header", () => {
  const t = makeCsrfToken(SECRET, "cred-a");
  assert.ok(verifyCsrf(SECRET, "cred-a", t, t));
  assert.ok(!verifyCsrf(SECRET, "cred-b", t, t), "token from another session");
  assert.ok(!verifyCsrf("other-secret", "cred-a", t, t), "wrong signing secret");
  assert.ok(!verifyCsrf(SECRET, "cred-a", t, null), "header missing");
  assert.ok(!verifyCsrf(SECRET, "cred-a", undefined, t), "cookie missing");
  assert.ok(!verifyCsrf(SECRET, "cred-a", t, makeCsrfToken(SECRET, "cred-a")), "header from another token");
  const [nonce] = t.split(".");
  assert.ok(!verifyCsrf(SECRET, "cred-a", `${nonce}.forged`, `${nonce}.forged`), "forged signature");
});

test("login issues a CSRF cookie only for browsers, bound to the new credential", async () => {
  const store = new MemoryAuthStore();
  const b = await issue(store, "browser");
  assert.ok(b.csrf && verifyCsrf(SECRET, b.credential.id, b.csrf, b.csrf));
  const i = await issue(store, "ios");
  assert.equal(i.csrf, null);
});

// ---- ID-T13: login abuse with a fake clock ----
test("ID-T13: backoff schedule 1,2,4... after 5 failures, capped at 15 minutes", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(backoffSeconds), [0, 0, 0, 0, 1, 2, 4, 8]);
  assert.equal(backoffSeconds(30), 900);
});

test("ID-T13: per-address 429 with Retry-After, success resets, other addresses unaffected", async () => {
  const store = new MemoryAuthStore();
  let now = T0;
  for (let i = 1; i <= 4; i++) {
    assert.equal((await login(store, cfg, input({ password: "wrong" }), now)).kind, "failed");
    now = at(i * 100);
  }
  assert.equal((await login(store, cfg, input({ password: "wrong" }), now)).kind, "failed"); // 5th: 1s wait begins
  const blocked = await login(store, cfg, input(), now);
  assert.deepEqual(blocked, { kind: "rate_limited", retryAfterS: 1 });
  assert.equal((await login(store, cfg, input({ source: "10.0.0.2" }), now)).kind, "ok", "other address unaffected");
  now = new Date(now.getTime() + 1000);
  assert.equal((await login(store, cfg, input({ password: "wrong" }), now)).kind, "failed"); // 6th: 2s
  const r = await login(store, cfg, input(), new Date(now.getTime() + 500));
  assert.deepEqual(r, { kind: "rate_limited", retryAfterS: 2 });
  assert.equal((await login(store, cfg, input(), new Date(now.getTime() + 2000))).kind, "ok");
  assert.equal(store.attempts.get("10.0.0.1"), undefined, "success resets the address");
});

test("ID-T13: rate-limited attempts don't verify the password (correct password still 429)", async () => {
  const store = new MemoryAuthStore();
  for (let i = 0; i < 5; i++) await login(store, cfg, input({ password: "wrong" }), T0);
  assert.equal((await login(store, cfg, input(), T0)).kind, "rate_limited");
});

test("ID-T13: window resets after 15 minutes without failures", async () => {
  const store = new MemoryAuthStore();
  for (let i = 0; i < 4; i++) await login(store, cfg, input({ password: "wrong" }), T0);
  const later = at(15 * 60 * 1000);
  await login(store, cfg, input({ password: "wrong" }), later);
  assert.equal(store.attempts.get("10.0.0.1")!.failures, 1);
});

test("ID-T13: global slowdown above 30 failures/hour is a delay, never a lockout", async () => {
  const store = new MemoryAuthStore();
  for (let i = 0; i < 31; i++) await login(store, cfg, input({ password: "wrong", source: `10.1.0.${i}` }), T0);
  assert.equal(store.attempts.get(GLOBAL_SOURCE)!.failures, 31);
  const ok = await login(store, cfg, input({ source: "10.2.0.1" }), at(1000));
  assert.equal(ok.kind, "ok");
  assert.ok(ok.kind === "ok" && ok.delayMs > 0, "slowed, not refused");
  const afterHour = await login(store, cfg, input({ source: "10.2.0.2" }), at(60 * 60 * 1000));
  assert.ok(afterHour.kind === "ok" && afterHour.delayMs === 0);
});

test("ID-T13: failures are audited without the password and don't reveal a reason", async () => {
  const store = new MemoryAuthStore();
  const r = await login(store, cfg, input({ password: "hunter2-placeholder" }), T0);
  assert.deepEqual(Object.keys(r).sort(), ["delayMs", "kind"]);
  assert.ok(!JSON.stringify(store.audits).includes("hunter2"));
  assert.ok(store.audits.some((a) => a.event === "login_failed" && a.source === "10.0.0.1"));
});

// ---- ID-T15 (unit half): store down ----
test("ID-T15: a store outage throws (callers answer 503); nothing falls back to allow", async () => {
  const store = new MemoryAuthStore();
  const { token } = await issue(store, "browser");
  store.down = true;
  await assert.rejects(authenticate(store, token, T0));
  await assert.rejects(login(store, cfg, input(), T0));
  await assert.rejects(startup(store, PASSWORD, T0));
});

// ---- ID-T16: lifetimes ----
test("ID-T16: browser session is a fixed 30 days; use doesn't extend it", async () => {
  const store = new MemoryAuthStore();
  const { token, credential } = await issue(store, "browser");
  assert.equal(credential.expires_at.getTime(), T0.getTime() + BROWSER_TTL_MS);
  assert.equal((await authenticate(store, token, at(29 * DAY))).status, "ok");
  assert.equal((await authenticate(store, token, at(30 * DAY))).status, "expired");
});

test("ID-T16: iOS expires after 90 days idle, slides on use", async () => {
  const store = new MemoryAuthStore();
  const { token } = await issue(store, "ios");
  assert.equal((await authenticate(store, token, at(89 * DAY))).status, "ok"); // use slides
  assert.equal((await authenticate(store, token, at(89 * DAY + IOS_IDLE_MS - 1))).status, "ok");
  const idle = await issue(store, "ios");
  assert.equal((await authenticate(store, idle.token, at(IOS_IDLE_MS))).status, "expired");
});

test("ID-T16: iOS family hard cap at 180 days, even with constant use and rotation", async () => {
  const store = new MemoryAuthStore();
  let { token, credential } = await issue(store, "ios");
  for (let d = 30; d < 180; d += 30) {
    assert.equal((await authenticate(store, token, at(d * DAY))).status, "ok");
    const r = await rotate(store, credential, at(d * DAY));
    assert.equal(r.kind, "ok");
    if (r.kind !== "ok") return;
    ({ token, credential } = r);
    assert.ok(credential.expires_at.getTime() <= T0.getTime() + IOS_FAMILY_MAX_MS, "rotation never extends the cap");
  }
  assert.equal((await authenticate(store, token, at(179 * DAY))).status, "ok");
  assert.equal((await authenticate(store, token, at(180 * DAY))).status, "expired");
});

test("ID-T16: shouldRotate after 30 days, iOS only", async () => {
  const store = new MemoryAuthStore();
  const i = await issue(store, "ios");
  const b = await issue(store, "browser");
  assert.ok(!shouldRotate(i.credential, at(29 * DAY)));
  assert.ok(shouldRotate(i.credential, at(30 * DAY)));
  assert.ok(!shouldRotate(b.credential, at(30 * DAY)));
});

// ---- ID-T17: lifecycle ----
test("ID-T17: rotation is atomic: new works, old is revoked, same family, rotated_from set", async () => {
  const store = new MemoryAuthStore();
  const old = await issue(store, "ios");
  const r = await rotate(store, old.credential, at(DAY));
  assert.equal(r.kind, "ok");
  if (r.kind !== "ok") return;
  assert.equal((await authenticate(store, old.token, at(DAY))).status, "revoked");
  assert.equal((await authenticate(store, r.token, at(DAY))).status, "ok");
  assert.equal(r.credential.family_id, old.credential.family_id);
  assert.equal(r.credential.rotated_from, old.credential.id);
  assert.equal(r.credential.device_name, "Test phone");
  assert.equal((await rotate(store, old.credential, at(DAY))).kind, "already_revoked", "a revoked credential can't rotate twice");
});

test("ID-T17: browser credentials don't rotate", async () => {
  const store = new MemoryAuthStore();
  const b = await issue(store, "browser");
  assert.equal((await rotate(store, b.credential, T0)).kind, "not_allowed");
});

test("ID-T17: logout revokes server-side; reuse is refused", async () => {
  const store = new MemoryAuthStore();
  const { token, credential } = await issue(store, "browser");
  await logout(store, credential, at(1000));
  assert.equal((await authenticate(store, token, at(2000))).status, "revoked");
  assert.equal(store.creds.get(credential.id)!.revoked_reason, "logout");
});

test("ID-T17: devices list, revoke one (own only), revoke all", async () => {
  const store = new MemoryAuthStore();
  const a = await issue(store, "browser");
  const b = await issue(store, "ios");
  const other = await store.insert({ tokenHash: hashToken("x"), principal: "someone-else", kind: "browser", deviceName: null,
    now: T0, expiresAt: at(DAY), familyId: "f", familyIssuedAt: T0, rotatedFrom: null });
  const list = await listDevices(store, cfg.ownerId, a.credential.id);
  assert.equal(list.length, 2);
  assert.ok(list.find((d) => d.id === a.credential.id)!.current);
  assert.ok(!JSON.stringify(list).includes(a.token), "no token in the list");
  assert.equal(await revokeDevice(store, cfg.ownerId, other.id, T0), false, "can't revoke another principal's credential");
  assert.equal(await revokeDevice(store, cfg.ownerId, b.credential.id, T0), true);
  assert.equal((await authenticate(store, b.token, at(1))).status, "revoked");
  assert.equal(await revokeAllDevices(store, cfg.ownerId, at(2)), 1);
  assert.equal((await authenticate(store, a.token, at(3))).status, "revoked");
  assert.equal(store.creds.get(other.id)!.revoked_at, null, "other principal untouched");
});

test("ID-T17: password change at startup revokes everything; same password doesn't", async () => {
  const store = new MemoryAuthStore();
  const first = await startup(store, PASSWORD, T0);
  assert.equal(first.revoked, 0, "first start has nothing to revoke");
  const { token } = await issue(store, "browser");
  const again = await startup(store, PASSWORD, at(1));
  assert.equal(again.revoked, 0);
  assert.equal(again.csrfSecret, first.csrfSecret, "CSRF secret is stable across restarts");
  assert.equal((await authenticate(store, token, at(2))).status, "ok");
  const changed = await startup(store, "a-new-password", at(3));
  assert.equal(changed.revoked, 1);
  assert.equal((await authenticate(store, token, at(4))).status, "revoked");
  assert.ok(!store.meta.get("password_fingerprint")!.includes("a-new-password"));
});

test("password fingerprint is salted scrypt", () => {
  const a = passwordFingerprint("p");
  assert.notEqual(a, passwordFingerprint("p"), "salted");
  assert.ok(fingerprintMatches("p", a));
  assert.ok(!fingerprintMatches("q", a));
  assert.ok(!fingerprintMatches("p", null));
});

// ---- ID-T14 (unit half): legacy token format ----
test("ID-T14: legacy expiresAt.HMAC tokens are recognised; new credentials are not", () => {
  assert.ok(looksLikeLegacyToken(`${T0.getTime()}.${"ab".repeat(32)}`));
  assert.ok(!looksLikeLegacyToken(newToken("browser").token));
  assert.ok(!looksLikeLegacyToken("123.abc"));
  assert.ok(!looksLikeLegacyToken(undefined));
});
