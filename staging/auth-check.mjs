// ID-0 step 3 HTTP checks (docs/memory-wp-id-0-auth-contract.md §6), run by
// scripts/staging.sh id0-step3 inside staging-net against the staging-built
// chat-ui. One phase per run (PHASE); staging.sh changes the world between
// phases (edits rows, restarts chat-ui with a new password, stops Postgres).
// State between phases travels in STATE (staging-only synthetic credentials,
// never printed). Prints PASS/FAIL lines; the last line is "STATE <json>".
import { createHmac } from "node:crypto";

const BASE = process.env.BASE;
const ECHO = process.env.ECHO;
const ORIGIN = BASE; // AMY_PUBLIC_ORIGINS in staging
const PASSWORD = process.env.STAGING_AUTH_PASSWORD;
const PHASE = process.env.PHASE;
const S = JSON.parse(process.env.STATE || "{}");
let failed = 0;
const pass = (m) => console.log(`PASS  ${m}`);
const fail = (m) => { console.log(`FAIL  ${m}`); failed++; };
const check = (cond, m) => (cond ? pass(m) : fail(m));

async function req(path, { method = "GET", cookie, csrf, bearer, origin, referer, body, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (csrf) h["x-csrf-token"] = csrf;
  if (bearer) h.authorization = `Bearer ${bearer}`;
  if (origin) h.origin = origin;
  if (referer) h.referer = referer;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers, setCookies: res.headers.getSetCookie() };
}
const last = async () => (await fetch(ECHO + "/last")).json();
const cookieVal = (setCookies, name) => {
  const c = setCookies.find((s) => s.startsWith(name + "="));
  return c ? { value: decodeURIComponent(c.split(";")[0].slice(name.length + 1)), attrs: c.toLowerCase() } : null;
};

async function browserLogin(password = PASSWORD) {
  const r = await req("/api/auth/login", { method: "POST", origin: ORIGIN, body: { password } });
  const s = cookieVal(r.setCookies, "amy_session");
  const c = cookieVal(r.setCookies, "amy_csrf");
  return { r, cookie: s && c ? `amy_session=${s.value}; amy_csrf=${encodeURIComponent(c.value)}` : null, csrf: c?.value, s, c };
}
async function iosLogin(deviceName, password = PASSWORD, xff) {
  const r = await req("/api/auth/login", { method: "POST", body: deviceName ? { password, deviceName } : { password }, headers: xff ? { "x-forwarded-for": xff } : {} });
  return { r, token: r.json?.token };
}
const chat = (opts, body = { message: "hi", sessionId: "staging-thread", userId: "intruder" }) =>
  req("/api/chat", { method: "POST", body, ...opts });
const authed = (opts) => req("/api/auth/devices", opts); // touches only the auth database

async function main() {
  const h = await req("/api/health");
  check(h.status === 200 && h.json?.auth === "up", `health reports auth up (${h.text})`);

  let r = await req("/api/home");
  check(r.status === 401 && r.json?.error === "unauthenticated", "no credential: API 401 unauthenticated");
  r = await req("/chat");
  check(r.status === 307 && (r.headers.get("location") || "").includes("/login?from=%2Fchat"), "no credential: page redirects to /login");
  r = await req("/api/home", { headers: { "x-amy-principal": "intruder", "x-amy-credential-id": "x", "x-amy-credential-kind": "ios" } });
  check(r.status === 401, "client-supplied x-amy-principal without a credential: 401");

  // ---- login ----
  r = await req("/api/auth/login", { method: "POST", origin: "http://evil.example", body: { password: PASSWORD } });
  check(r.status === 403 && r.json?.error === "csrf_origin", "browser login from a foreign Origin: 403 (login CSRF)");
  r = await req("/api/auth/login", { method: "POST", origin: ORIGIN, body: { password: "wrong-password" } });
  check(r.status === 401 && JSON.stringify(r.json) === '{"error":"login_failed"}', "wrong password: 401 with no reason");

  const A = await browserLogin();
  check(A.r.status === 200 && A.cookie, "browser login: 200 with session + CSRF cookies");
  check(A.r.json && !("token" in A.r.json) && !A.r.text.includes("amy_s_"), "browser login: no token in the response body");
  check(A.s && /^amy_s_[A-Za-z0-9_-]{43}$/.test(A.s.value), "browser credential is amy_s_ + 32 random bytes");
  check(A.s?.attrs.includes("httponly") && A.s?.attrs.includes("samesite=lax"), "amy_session is HttpOnly, SameSite=Lax");
  check(A.c && !A.c.attrs.includes("httponly"), "amy_csrf is readable by the page (not HttpOnly)");
  const B = await browserLogin();
  const I1 = await iosLogin("Staging phone");
  check(I1.r.status === 200 && /^amy_d_[A-Za-z0-9_-]{43}$/.test(I1.token || "") && I1.r.json?.expiresAt, "native login (no Origin): amy_d_ token in the body");
  const I2 = await iosLogin(null);
  check(I2.r.status === 200 && I2.token, "native login without deviceName (pre-step-5 iOS app) still works");
  const I3 = await iosLogin("Expire idle");
  const I4 = await iosLogin("Expire cap");
  const C = await browserLogin();

  // ---- ID-T1: identity is the credential's principal, never the request ----
  r = await chat({ cookie: A.cookie, csrf: A.csrf, origin: ORIGIN, headers: { "x-amy-principal": "intruder" } });
  let e = await last();
  check(r.status === 200 && e?.path === "/webhook" && e.body?.userId === "staging-owner",
    `ID-T1 browser: body userId "intruder" + spoofed x-amy-principal -> forwarded userId ${JSON.stringify(e?.body?.userId)}`);
  r = await chat({ bearer: I1.token });
  e = await last();
  check(r.status === 200 && e?.body?.userId === "staging-owner", `ID-T1 iOS bearer: forwarded userId ${JSON.stringify(e?.body?.userId)}`);
  r = await req("/api/amy/user-profile?userId=intruder", { bearer: I1.token });
  e = await last();
  check(r.status === 200 && e?.path === "/user-profile" && e.query?.user_id === "staging-owner",
    `ID-T1 user-profile: ?userId=intruder ignored, fetched for user_id=${JSON.stringify(e?.query?.user_id)}`);

  // ---- ID-T3: no, unknown or legacy credential -> 401 and nothing reaches agent-service ----
  {
    const before = (await last()).count;
    const tries = [
      {}, { bearer: "amy_d_" + "A".repeat(43) }, { cookie: "amy_session=amy_s_" + "B".repeat(43) },
      { bearer: `${Date.now() + 1e6}.${"c".repeat(64)}` },
    ];
    let ok = true;
    for (const t of tries) {
      if ((await chat(t)).status !== 401) ok = false;
      if ((await req("/api/amy/user-profile", t)).status !== 401) ok = false;
    }
    const after = (await last()).count;
    check(ok && after === before, `ID-T3 no/unknown/legacy credential: chat + user-profile 401, agent-service calls ${before} -> ${after}`);
  }

  // ---- ID-T12: CSRF ----
  r = await chat({ cookie: A.cookie, origin: ORIGIN });
  check(r.status === 403 && r.json?.error === "csrf_token", "ID-T12 cookie POST without X-CSRF-Token: 403");
  r = await chat({ cookie: A.cookie, csrf: B.csrf, origin: ORIGIN });
  check(r.status === 403 && r.json?.error === "csrf_token", "ID-T12 CSRF token of another session: 403");
  r = await chat({ cookie: A.cookie, csrf: A.csrf + "x", origin: ORIGIN });
  check(r.status === 403, "ID-T12 header not matching the cookie: 403");
  r = await chat({ cookie: A.cookie, csrf: A.csrf, origin: "http://evil.example" });
  check(r.status === 403 && r.json?.error === "csrf_origin", "ID-T12 foreign Origin: 403");
  r = await chat({ cookie: A.cookie, csrf: A.csrf, origin: "http://chat-ui:3000.evil.example" });
  check(r.status === 403, "ID-T12 prefix-matching Origin: 403 (exact match only)");
  r = await chat({ cookie: A.cookie, csrf: A.csrf });
  check(r.status === 403 && r.json?.error === "csrf_origin", "ID-T12 no Origin and no Referer: 403");
  r = await chat({ cookie: A.cookie, csrf: A.csrf, referer: "http://evil.example/x" });
  check(r.status === 403, "ID-T12 no Origin, foreign Referer: 403");
  r = await chat({ cookie: A.cookie, csrf: A.csrf, referer: ORIGIN + "/chat" });
  check(r.status === 200, "ID-T12 no Origin, same-origin Referer + token: allowed");
  r = await chat({ cookie: A.cookie, csrf: A.csrf, origin: ORIGIN });
  check(r.status === 200, "ID-T12 correct Origin + token: allowed");
  r = await chat({ bearer: I1.token, origin: "http://evil.example" });
  check(r.status === 200, "ID-T12 bearer requests are exempt (no cookie ambient authority)");
  r = await chat({ bearer: I1.token, cookie: A.cookie });
  e = await last();
  check(r.status === 200, "ID-T12 bearer + cookie: the bearer is used (no CSRF demanded)");
  r = await req("/api/auth/devices", { cookie: A.cookie, origin: "http://evil.example" });
  check(r.status === 200, "ID-T12 GET is not CSRF-checked (GET routes don't change state)");

  // ---- ID-T13: login abuse (per address via x-forwarded-for) ----
  const ip = "203.0.113.7";
  for (let i = 0; i < 5; i++) await iosLogin("x", "wrong-password", ip);
  r = (await iosLogin("x", PASSWORD, ip)).r;
  check(r.status === 429 && Number(r.headers.get("retry-after")) >= 1, `ID-T13 6th attempt after 5 failures: 429 Retry-After ${r.headers.get("retry-after")} (correct password not checked)`);
  r = (await iosLogin("x", PASSWORD, "203.0.113.8")).r;
  check(r.status === 200, "ID-T13 another address is not affected");

  // ---- ID-T14: legacy expiresAt.HMAC tokens, across the route inventory ----
  const exp = Date.now() + 30 * 24 * 3600 * 1000;
  const legacy = `${exp}.${createHmac("sha256", PASSWORD).update(String(exp)).digest("hex")}`; // exactly what the old chat-ui issued
  const routes = (process.env.ROUTES || "").split("\n").filter(Boolean).map((l) => l.split(" "));
  check(routes.length >= 40, `route inventory: ${routes.length} (method, route) pairs`);
  let bad = [];
  for (const [method, path] of routes) {
    if (path === "/api/auth/login" || path === "/api/health") continue; // public: no credential involved
    for (const via of ["cookie", "bearer"]) {
      const o = via === "cookie" ? { cookie: `amy_session=${legacy}` } : { bearer: legacy };
      if (method === "POST" && path === "/api/auth/logout") continue;
      const x = await req(path, { method, ...o, origin: ORIGIN, body: method === "GET" ? undefined : {} });
      if (!(x.status === 401 && x.json?.error === "reauth_required")) bad.push(`${via} ${method} ${path} -> ${x.status} ${x.text.slice(0, 60)}`);
    }
  }
  check(bad.length === 0, `ID-T14 legacy token (cookie and bearer) -> 401 reauth_required on every other route${bad.length ? ": " + bad.slice(0, 5).join("; ") : ""}`);
  r = await req("/display", { cookie: `amy_session=${legacy}` });
  check(r.status === 307 && (r.headers.get("location") || "").includes("/login"), "ID-T14 legacy cookie on a page: redirected to /login");
  r = await req("/login", { cookie: `amy_session=${legacy}` });
  check(r.status === 200, "ID-T14 legacy cookie: /login renders");
  r = await req("/api/auth/logout", { method: "POST", cookie: `amy_session=${legacy}` });
  const cleared = cookieVal(r.setCookies, "amy_session");
  check(r.status === 200 && cleared && (cleared.value === "" || cleared.attrs.includes("expires=thu, 01 jan 1970")), "ID-T14 legacy cookie: POST /api/auth/logout works and clears it");

  // ---- devices list ----
  r = await authed({ cookie: A.cookie });
  const devices = r.json?.devices || [];
  check(r.status === 200 && devices.length >= 8, `devices list: ${devices.length} credentials`);
  check(!/amy_[sd]_/.test(r.text), "devices list carries no token");
  check(devices.filter((d) => d.current).length === 1, "devices list marks exactly one current credential");
  const id = (name) => devices.find((d) => d.deviceName === name)?.id;
  const cid = async (cookie) => (await authed({ cookie })).json?.devices.find((d) => d.current)?.id;

  return {
    A: { cookie: A.cookie, csrf: A.csrf }, B: { cookie: B.cookie, csrf: B.csrf }, C: { cookie: C.cookie, id: await cid(C.cookie) },
    I1: { token: I1.token }, I2: { token: I2.token, id: devices.find((d) => d.deviceName === "iOS app")?.id },
    I3: { token: I3.token, id: id("Expire idle") }, I4: { token: I4.token, id: id("Expire cap") },
  };
}

async function lifecycle() { // ID-T17 over HTTP
  let r = await req("/api/auth/rotate", { method: "POST", bearer: S.I1.token });
  const next = r.json?.token;
  check(r.status === 200 && /^amy_d_/.test(next || "") && next !== S.I1.token, "ID-T17 rotate: new iOS token issued");
  check((await authed({ bearer: S.I1.token })).status === 401, "ID-T17 rotate: the old token is refused");
  check((await authed({ bearer: next })).status === 200, "ID-T17 rotate: the new token works");
  r = await req("/api/auth/rotate", { method: "POST", cookie: S.A.cookie, csrf: S.A.csrf, origin: ORIGIN });
  check(r.status === 403, "ID-T17 browser sessions can't rotate");

  r = await req("/api/auth/logout", { method: "POST", cookie: S.B.cookie, csrf: S.B.csrf, origin: ORIGIN });
  check(r.status === 200, "ID-T17 logout (browser B): 200");
  check((await authed({ cookie: S.B.cookie })).status === 401, "ID-T17 logout revoked B server-side: reusing its cookie is refused");
  check((await authed({ cookie: S.A.cookie })).status === 200, "ID-T17 logout of B leaves A signed in");

  r = await req(`/api/auth/devices/${S.I2.id}/revoke`, { method: "POST", cookie: S.A.cookie, csrf: S.A.csrf, origin: ORIGIN });
  check(r.status === 200, "ID-T17 revoke one device from the Devices API");
  check((await authed({ bearer: S.I2.token })).status === 401, "ID-T17 the revoked device is refused on its next request");
  {
    const before = (await last()).count;
    const s1 = (await chat({ bearer: S.I2.token })).status;
    const s2 = (await chat({ bearer: S.I1.token })).status; // rotated away
    const s3 = (await chat({ cookie: S.B.cookie, csrf: S.B.csrf, origin: ORIGIN })).status; // logged out
    const after = (await last()).count;
    check(s1 === 401 && s2 === 401 && s3 === 401 && after === before,
      `ID-T6/T3 revoked iOS, rotated-away iOS, logged-out browser: ${s1}/${s2}/${s3}, agent-service calls ${before} -> ${after}`);
  }
  r = await req(`/api/auth/devices/00000000-0000-0000-0000-000000000000/revoke`, { method: "POST", cookie: S.A.cookie, csrf: S.A.csrf, origin: ORIGIN });
  check(r.status === 404, "ID-T17 revoking an unknown credential: 404");
  return { ...S, I1: { token: next } };
}

async function expiry() { // ID-T16 against the real store (rows aged by staging.sh)
  check((await authed({ cookie: S.C.cookie })).status === 401, "ID-T16 browser session past expires_at: 401");
  check((await authed({ bearer: S.I3.token })).status === 401, "ID-T16 iOS idle > 90 days: 401");
  check((await authed({ bearer: S.I4.token })).status === 401, "ID-T16 iOS family older than 180 days: 401 (even though expires_at is ahead)");
  check((await authed({ bearer: S.I1.token })).status === 200, "ID-T16 control: a live iOS credential still works");
  return S;
}

async function passwordChanged() { // ID-T17: chat-ui restarted with a new password
  const NEW = process.env.NEW_PASSWORD;
  check((await authed({ bearer: S.I1.token })).status === 401, "ID-T17 password change: existing iOS credential revoked");
  check((await authed({ cookie: S.A.cookie })).status === 401, "ID-T17 password change: existing browser session revoked");
  check((await iosLogin("x", PASSWORD)).r.status === 401, "ID-T17 the old password no longer logs in");
  const D = await browserLogin(NEW);
  const I = await iosLogin("After change", NEW);
  check(D.r.status === 200 && I.r.status === 200, "ID-T17 the new password logs in");
  let r = await req("/api/auth/devices/revoke-all", { method: "POST", cookie: D.cookie, csrf: D.csrf, origin: ORIGIN });
  check(r.status === 200, `ID-T17 revoke all: ${r.json?.revoked} revoked`);
  check((await authed({ cookie: D.cookie })).status === 401 && (await authed({ bearer: I.token })).status === 401, "ID-T17 after revoke all, every credential is refused");
  const E = await iosLogin("For DB-down", NEW);
  return { I: { token: E.token } };
}

async function dbDown() { // ID-T15
  const h = await req("/api/health");
  check(h.status === 200 && h.json?.auth === "down", `ID-T15 health reports auth down (${h.text})`);
  let r = await authed({ bearer: S.I.token });
  check(r.status === 503 && r.json?.error === "auth_unavailable", "ID-T15 authenticated API with a valid credential: 503 (fail closed)");
  r = await req("/chat", { bearer: S.I.token });
  check(r.status === 503, "ID-T15 page with a valid credential: 503");
  r = await iosLogin("x", process.env.NEW_PASSWORD);
  check(r.r.status === 503, "ID-T15 login: 503");
  r = await req("/api/home", { bearer: `${Date.now() + 1e6}.${"a".repeat(64)}` });
  check(r.status === 401 && r.json?.error === "reauth_required", "ID-T15 legacy token still gets reauth_required (no fallback to the old scheme)");
  return S;
}

async function dbUp() {
  let up = false;
  for (let i = 0; i < 20 && !up; i++) {
    up = (await req("/api/health")).json?.auth === "up";
    if (!up) await new Promise((r) => setTimeout(r, 1000));
  }
  check(up, "ID-T15 health back to auth up after Postgres returns");
  check((await authed({ bearer: S.I.token })).status === 200, "ID-T15 the same credential works again (no restart needed)");
  return S;
}

const phases = { main, lifecycle, expiry, passwordChanged, dbDown, dbUp };
const out = await phases[PHASE]();
console.log(`STATE ${JSON.stringify(out)}`);
process.exit(failed ? 1 : 0);
