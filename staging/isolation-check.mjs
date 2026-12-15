// WP-STG production-isolation connectivity test (STG-T2, runtime half).
// Runs INSIDE a staging container (piped into `node -` by
// scripts/staging.sh verify). No dependencies, Node built-ins only.
//
// Input: env ISOLATION_TARGETS, JSON
//   { mustFail: [{ label, host, port }], mustNotResolve: [name],
//     mustConnect: [{ label, host, port }], stagingAddresses: [ip] }
// - mustFail: production container IPs and ports, host-published production
//   ports, and the internet. A successful TCP connection FAILS the test.
// - mustNotResolve: production-only container and service names.
// - mustConnect: staging's own services (positive controls, so a broken
//   probe can't pass by failing everything).
// Prints one line per check and a summary; exit 0 only if every check passes.
import net from "node:net";
import dns from "node:dns/promises";

const T = JSON.parse(process.env.ISOLATION_TARGETS ?? "{}");
const TIMEOUT_MS = 3000;
const CONCURRENCY = 8;
const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;

// Name resolution is done explicitly BEFORE connecting, and connects go to
// IP addresses only. Otherwise a connect timeout could come from DNS-lookup
// starvation (Node resolves names on a 4-thread pool) rather than from
// isolation, and a negative check would pass for the wrong reason.
async function resolve(name) {
  if (IPV4.test(name)) return { address: name };
  try { return { address: (await dns.lookup(name, { family: 4 })).address }; }
  catch (e) { return { error: e.code ?? "unresolved" }; }
}

function connectIp(ip, port) {
  return new Promise((done) => {
    const s = net.connect({ host: ip, port });
    const timer = setTimeout(() => finish("timeout"), TIMEOUT_MS);
    function finish(r) { clearTimeout(timer); s.destroy(); done(r); }
    s.once("connect", () => finish("connected"));
    s.once("error", (e) => finish(e.code ?? "error"));
  });
}

async function pool(items, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

const results = [];
const record = (ok, what, detail) => results.push({ ok, line: `${ok ? "PASS" : "FAIL"}  ${what}  (${detail})` });

// 1. Positive controls first, one at a time: the probe must be able to reach
//    staging's own services, or every negative result below is meaningless.
for (const t of T.mustConnect ?? []) {
  const a = await resolve(t.host);
  const r = a.address ? await connectIp(a.address, t.port) : `unresolved: ${a.error}`;
  record(r === "connected", `positive control: ${t.label} ${t.host}:${t.port}`, r);
}
const controlsOk = results.every((r) => r.ok);

// 2. Production names must not resolve, except a short name staging also
//    uses (postgres, ollama, memory-engine), and then only to a staging address.
await pool(T.mustNotResolve ?? [], async (name) => {
  const a = await resolve(name);
  if (!a.address) return record(true, `name not reachable: ${name}`, a.error);
  const own = (T.stagingAddresses ?? []).includes(a.address);
  record(own, `name not reachable: ${name}`, `resolved to ${own ? "a staging address" : "a NON-staging address"}`);
});

// 3. No TCP connection to any production address, host-published port or the
//    internet. A name that doesn't resolve has no route by construction.
await pool(T.mustFail ?? [], async (t) => {
  const a = await resolve(t.host);
  if (!a.address) return record(true, `no route: ${t.label} ${t.host}:${t.port}`, `unresolved: ${a.error}`);
  const r = await connectIp(a.address, t.port);
  record(r !== "connected", `no route: ${t.label} ${t.host}:${t.port}`, r);
});

if (!controlsOk) record(false, "positive controls failed, so the negative results above prove nothing", "probe broken");

results.sort((a, b) => Number(a.ok) - Number(b.ok));
for (const r of results) console.log(r.line);
const failed = results.filter((r) => !r.ok).length;
const total = results.length;
console.log(`isolation: ${total - failed}/${total} checks passed`);
if (total === 0) { console.log("isolation: no checks supplied"); process.exit(2); }
process.exit(failed ? 1 : 0);
