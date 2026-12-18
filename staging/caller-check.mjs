// ID-0 step 4 staging evidence (scripts/staging.sh id0-step4). Runs in a
// throwaway node:22-alpine container on staging-net, piped into `node -`.
// Node built-ins only.
//
// Sends legitimate traffic (through the real chat-ui, and as skills-mcp) and
// every violation class straight to the real agent-service in log mode.
// Checks that nothing is blocked (HTTP 200, and a real streamed reply on
// /webhook), and prints one `EXPECT {...}` line per request: the caller_auth
// record agent-service must have written for it. staging/caller_records.py
// matches those against agent-service's actual log. Each direct probe has
// its own User-Agent so its record is unambiguous.
//
// Never prints a credential: tokens come from the environment and are only
// put in request headers.
import { networkInterfaces } from "node:os";

const { BASE, AGENT, STAGING_AUTH_PASSWORD, OWNER } = process.env;
const T = {
  chat: process.env.TOKEN_CHAT_UI,
  dev: process.env.TOKEN_DEV_HARNESS,
  skills: process.env.TOKEN_SKILLS_MCP,
  unknown: process.env.TOKEN_UNKNOWN_CALLER,
  invalid: process.env.TOKEN_INVALID,
};
for (const [k, v] of Object.entries({ BASE, AGENT, STAGING_AUTH_PASSWORD, OWNER, ...T })) {
  if (!v) { console.log(`FAIL  missing env ${k}`); process.exit(1); }
}
const myIp = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
console.log(`SELF ${JSON.stringify({ ip: myIp })}`);

let failed = 0;
const pass = (m) => console.log(`PASS  ${m}`);
const fail = (m) => { failed++; console.log(`FAIL  ${m}`); };
const expect = (e) => console.log(`EXPECT ${JSON.stringify(e)}`);

function summarizeStream(text) {
  const events = text.split("\n").filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return { type: "unparseable" }; } });
  const items = events.filter((e) => e.type === "item" && e.content).length;
  const errors = events.filter((e) => e.type === "error" || e.type === "unparseable").length;
  return { events: events.length, items, errors };
}

// A /webhook turn must not be blocked: 200 and a streamed reply.
async function turnOk(label, res) {
  const s = summarizeStream(await res.text());
  if (res.status === 200 && s.items > 0 && s.errors === 0) pass(`${label}: http 200, ${s.items} reply items, not blocked`);
  else fail(`${label}: http ${res.status}, ${s.items} reply items, ${s.errors} errors`);
}

// ---- legitimate traffic -------------------------------------------------

// chat-ui, end to end: the step 3 iOS-style login, then real requests that
// chat-ui forwards to agent-service with its caller credential and the
// verified principal. The client also tries to spoof identity (body userId
// and an X-Amy-Principal header); neither may reach agent-service.
const login = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: STAGING_AUTH_PASSWORD, deviceName: "step4-check" }) });
const device = (await login.json().catch(() => ({}))).token;
if (login.status === 200 && device) pass("chat-ui login (device credential issued)"); else { fail(`chat-ui login: http ${login.status}`); process.exit(1); }
const ui = (path, init = {}) => fetch(`${BASE}${path}`, { ...init, headers: { authorization: `Bearer ${device}`, "content-type": "application/json", ...(init.headers ?? {}) } });

await turnOk("L1 chat-ui chat turn (client sent userId=intruder and X-Amy-Principal=eval-intruder)",
  await ui("/api/chat", { method: "POST", headers: { "x-amy-principal": "eval-intruder" }, body: JSON.stringify({ message: "Reply with the word ready.", sessionId: `stg-step4-${Date.now()}`, userId: "intruder" }) }));
expect({ name: "L1", match: { caller: "chat-ui", route: "POST /webhook", ua: "node" }, want: { violations: [], principal: "owner", claim: "owner", action: "allowed" }, source: "chat-ui" });

for (const [name, path, route] of [["L2", "/api/amy/user-profile", "GET /user-profile"], ["L3", "/api/amy/persona", "GET /persona"], ["L4", "/api/growth/opportunities", "GET /growth/opportunities"]]) {
  const r = await ui(path);
  if (r.status === 200) pass(`${name} chat-ui ${path}: http 200, not blocked`); else fail(`${name} chat-ui ${path}: http ${r.status}`);
  const principal = route === "GET /user-profile" ? "owner" : "none";
  expect({ name, match: { caller: "chat-ui", route, ua: "node" }, want: { violations: [], principal, claim: principal, action: "allowed" }, source: "chat-ui" });
}

const direct = (name, path, { token, principal, body, method = body ? "POST" : "GET" } = {}) =>
  fetch(`${AGENT}${path}`, {
    method,
    headers: {
      "user-agent": `step4-${name}`,
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(principal ? { "x-amy-principal": principal } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
const turn = (extra = {}) => ({ chatInput: "Reply with the word ready.", sessionId: `stg-step4-${Date.now()}`, ...extra });

// skills-mcp's shape (src/lib/growth-client.ts): its own credential, no principal.
{
  const r = await direct("L5", "/growth/opportunities", { token: T.skills });
  if (r.status === 200) pass("L5 skills-mcp credential on GET /growth/opportunities: http 200"); else fail(`L5 skills-mcp: http ${r.status}`);
  expect({ name: "L5", match: { ua: "step4-L5" }, want: { caller: "skills-mcp", violations: [], principal: "none", action: "allowed" }, source: "self" });
}
// event-bus's display health probe: public, never recorded.
{
  const r = await direct("L7", "/");
  // agent-service has no GET / handler (404 from the app itself); what matters
  // here is that caller auth neither refuses (401/403) nor records it.
  if (r.status !== 401 && r.status !== 403) pass(`L7 health probe GET /: http ${r.status} from the app, not refused by caller auth (public path)`);
  else fail(`L7 health probe: refused with http ${r.status}`);
  expect({ name: "L7", match: { ua: "step4-L7" }, absent: true });
}

// ---- violations: recorded, never blocked in log mode ----------------------

const cases = [
  ["V1", "no credential (an unidentified caller)", {}, ["missing_credential"], "-", "none", "none"],
  ["V2", "invalid credential", { token: T.invalid }, ["invalid_credential"], "-", "none", "none"],
  ["V3", "identity spoofing: owner claimed with no credential", { principal: OWNER }, ["missing_credential", "principal_without_credential"], "-", "owner", "none"],
  ["V4", "identity spoofing: dev-harness claims the owner", { token: T.dev, principal: OWNER }, ["principal_not_allowed"], "dev-harness", "owner", "none"],
  ["V5", "skills-mcp outside its routes (/webhook)", { token: T.skills }, ["route_not_allowed"], "skills-mcp", "none", "none"],
  ["V6", "chat-ui without a principal", { token: T.chat }, ["principal_missing"], "chat-ui", "none", "none"],
  ["V8", "unknown caller (configured name with no policy)", { token: T.unknown, principal: "test" }, ["invalid_credential", "principal_without_credential"], "-", "test:test", "none"],
  ["V9", "chat-ui asserts an identity outside its policy", { token: T.chat, principal: "someone-else" }, ["principal_not_allowed"], "chat-ui", "other", "none"],
];
for (const [name, label, opts, violations, caller, claim, principal] of cases) {
  await turnOk(`${name} ${label}`, await direct(name, "/webhook", { ...opts, body: turn() }));
  expect({ name, match: { ua: `step4-${name}` }, want: { caller, violations, claim, principal, action: "allowed (log only)" }, source: "self" });
}

// V7: a valid caller + principal, with a conflicting body userId: the
// verified principal is used and the conflict recorded.
await turnOk("V7 body userId conflicts with the verified principal", await direct("V7", "/webhook", { token: T.chat, principal: OWNER, body: turn({ userId: "eval-other" }) }));
expect({ name: "V7", match: { ua: "step4-V7" }, want: { caller: "chat-ui", violations: [], principal: "owner", action: "allowed" }, source: "self" });
expect({ name: "V7b", match: { violations: ["body_user_id_ignored"] }, want: { caller: "chat-ui", claim: "test:eval-other", principal: "owner", action: "verified principal used" } });

// ---- identity claims without a verified principal (PR #145 revision) ------
// Served in log mode, but run as the test identity: the owner claimed in the
// body userId / query user_id is recorded (privacy-safe), never used.
const claims = [
  ["I1", "unauthenticated body userId=owner", {}, ["missing_credential"], "-"],
  ["I2", "dev-harness (valid token) body userId=owner", { token: T.dev }, ["principal_missing"], "dev-harness"],
  ["I3", "chat-ui without a principal, body userId=owner", { token: T.chat }, ["principal_missing"], "chat-ui"],
  ["I4", "chat-ui with a disallowed principal, body userId=owner", { token: T.chat, principal: "someone-else" }, ["principal_not_allowed"], "chat-ui"],
];
for (const [name, label, opts, violations, caller] of claims) {
  await turnOk(`${name} ${label}`, await direct(name, "/webhook", { ...opts, body: turn({ userId: OWNER }) }));
  expect({ name, match: { ua: `step4-${name}` }, want: { caller, violations, principal: "none", action: "allowed (log only)" }, source: "self" });
}
expect({ name: "I1-I4 body claims", match: { violations: ["body_user_id_unverified"] }, count: 4, want: { claim: "owner", principal: "none", used: "test:test", action: "test default used" } });
for (const [name, label, opts, violations, caller] of [
  ["I5", "unauthenticated /user-profile?user_id=owner", {}, ["missing_credential"], "-"],
  ["I6", "chat-ui without a principal, /user-profile?user_id=owner", { token: T.chat }, ["principal_missing"], "chat-ui"],
]) {
  const r = await direct(name, `/user-profile?user_id=${encodeURIComponent(OWNER)}`, opts);
  if (r.status === 200) pass(`${name} ${label}: http 200, not blocked`); else fail(`${name} ${label}: http ${r.status}`);
  expect({ name, match: { ua: `step4-${name}` }, want: { caller, violations, principal: "none", action: "allowed (log only)" }, source: "self" });
}
expect({ name: "I5-I6 query claims", match: { violations: ["query_user_id_unverified"] }, count: 2, want: { claim: "owner", principal: "none", used: "test:test", action: "test default used" } });

console.log(failed ? `caller-check: ${failed} FAILED` : "caller-check: all requests served (log mode blocked nothing)");
process.exit(failed ? 1 : 0);
