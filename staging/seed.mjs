// WP-STG seed: the committed fixture corpus, loaded into staging through
// memory-engine's real HTTP endpoints (POST /ingest, POST /memory/proposals).
// No direct database writes.
//
// Runs inside a throwaway container on the sealed staging network (see
// scripts/staging.sh seed). Input: the corpus files baked into the seed
// image at /corpus (no host bind mounts in staging).
// Env:
//   MEMORY_URL     default http://memory-engine:3007
//   SEED_TOKEN     the staging agent-service caller secret
//
// Same proposal rules as memory-engine/evaluation/facts-loader.ts (entities
// first, facts in recorded order, same provenance mapping), with two
// deliberate differences, because staging is a verification environment, not
// the benchmark:
//   - timestamps are NOT rewritten to the fixture's dates; everything is
//     recorded "now" by the real write path;
//   - every turn is ingested with its session owner's userId, as production
//     callers do today (the legacy NULL-owner rows are a benchmark concern).
// Status differences from facts.json are reported, not hidden.
import { readFileSync } from "node:fs";

const URL_BASE = process.env.MEMORY_URL ?? "http://memory-engine:3007";
const TOKEN = process.env.SEED_TOKEN;
if (!TOKEN) { console.error("seed: SEED_TOKEN is required"); process.exit(2); }

const corpus = JSON.parse(readFileSync("/corpus/corpus.json", "utf8"));
const facts = JSON.parse(readFileSync("/corpus/facts.json", "utf8")).facts;
const ownerOf = new Map(corpus.sessions.map((s) => [s.id, s.owner]));
const turnById = new Map(corpus.turns.map((t) => [t.id, t]));

async function post(path, body, user) {
  const headers = { "content-type": "application/json" };
  if (user) { headers.authorization = `Bearer ${TOKEN}`; headers["x-amy-user-id"] = user; }
  const res = await fetch(URL_BASE + path, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (res.status >= 500 || res.status === 401 || res.status === 403) {
    throw new Error(`${path} -> ${res.status}: ${text.slice(0, 300)}`);
  }
  return { status: res.status, json };
}

// 1. Turns, in time order.
const rowOfTurn = new Map();
const turns = [...corpus.turns].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
for (const t of turns) {
  const r = await post("/ingest", {
    sessionId: t.session, role: t.role, content: t.content, grounding: t.grounding, userId: ownerOf.get(t.session),
  });
  if (r.status !== 201) throw new Error(`ingest ${t.id} -> ${r.status} ${JSON.stringify(r.json)}`);
  rowOfTurn.set(t.id, r.json.id);
}
console.log(`seed: ${rowOfTurn.size} turns ingested`);

// 2. Entities, then facts, through the write API.
const isSelf = (n) => n === "me";
const sourceFor = (f) => {
  const t = turnById.get(f.sourceTurns[0]);
  const messageRef = String(rowOfTurn.get(t.id));
  if (f.relation.mode === "correct" || f.relation.mode === "retract") {
    return { type: "human_correction", ref: t.session, messageRef, excerpt: t.content };
  }
  return { type: t.role === "assistant" ? "tool_observation" : "conversation", ref: t.session, messageRef };
};
const ungrounded = (f) => turnById.get(f.sourceTurns[0])?.grounding === "ungrounded";
const ordered = [...facts].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id));

const created = new Set();
for (const f of ordered) {
  if (ungrounded(f)) continue;
  const r = f.relation;
  const c = r.correction;
  for (const name of [r.subject, r.object, typeof c?.object === "string" ? c.object : null]) {
    if (!name || isSelf(name) || created.has(`${f.user}|${name}`)) continue;
    created.add(`${f.user}|${name}`);
    let res = await post("/memory/proposals", { source: sourceFor(f), entities: [{ name, type: "thing" }] }, f.user);
    let e = res.json.entities?.[0];
    if (e && (e.outcome === "needs_resolution" || e.outcome === "ambiguous")) {
      res = await post("/memory/proposals", {
        source: sourceFor(f), entities: [{ name, type: "thing", resolution: { requestId: e.resolution.requestId, choose: "new" } }],
      }, f.user);
      e = res.json.entities?.[0];
    }
    if (!e || (e.outcome !== "created" && e.outcome !== "resolved")) {
      throw new Error(`entity "${name}" (${f.id}): ${res.status} ${JSON.stringify(res.json).slice(0, 300)}`);
    }
  }
}

const relationOfFact = new Map();
const report = { loaded: 0, skipped: [], differ: [] };
for (const f of ordered) {
  if (ungrounded(f)) { report.skipped.push(f.id); continue; }
  const r = f.relation;
  const rel = { subject: isSelf(r.subject) ? { self: true } : r.subject, predicate: r.predicate,
    object: isSelf(r.object) ? { self: true } : r.object, mode: r.mode };
  for (const k of ["properties", "validFrom", "validUntil", "correction"]) if (r[k]) rel[k] = r[k];
  if (r.target && r.mode !== "replace") {
    const target = relationOfFact.get(r.target);
    if (!target) throw new Error(`${f.id} targets ${r.target}, which was not loaded`);
    rel.relationId = target;
  }
  const res = await post("/memory/proposals", { source: sourceFor(f), relations: [rel] }, f.user);
  const o = res.json.relations?.[0];
  if (!o?.relationId) { report.differ.push(`${f.id}: no relation (${o?.outcome ?? res.status} ${o?.reason ?? ""})`); continue; }
  report.loaded++;
  if (r.mode !== "retract") relationOfFact.set(f.id, o.relationId);
}
console.log(`seed: ${report.loaded} fact proposals accepted by the write API, ${report.skipped.length} skipped (ungrounded source)`);
for (const d of report.differ) console.log(`seed: differs from fixture: ${d}`);
console.log(`SEED_RELATIONS ${JSON.stringify(Object.fromEntries([...relationOfFact].map(([k, v]) => [v, k])))}`);
