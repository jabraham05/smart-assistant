// Scores held-out Planner runs (planner-heldout-v1, SPEC.md) - the
// interpretation against its expected fields, and retrieval SEPARATELY:
// retrieval success never changes an interpretation score.
//
//   npx tsx evaluation/heldout-score.ts --cases <cases.json> --pack <pack.json> --out <report.json> run1.json run2.json run3.json
//
// Dimensions (0/1, null = N/A): fromMemory, entities, predicate,
// direction, timeView, timePrecision, proposed, abstention. Critical
// failures are listed per case and run, apart from the aggregate.
import { readFileSync, writeFileSync } from "node:fs";

type Orientation = [string, string];
interface Expect {
  fromMemory: boolean;
  entities: string[] | null;
  relation: { predicates: string[]; orientations: Orientation[] } | null;
  abstainOk: boolean;
  broad: boolean;
  time: { view: string; date: string };
  includeProposed: boolean;
  critical: Array<{ predicate: string; subject: string; object: string; why: string }>;
  unreachable?: string;
}
interface Case { id: string; user: string; question: string; expect: Expect; retrieval: { expect: string[]; forbid: string[] } }
interface Rel { concept: string; predicate: string; subject: string; object: string }
interface MQ { fromMemory: boolean; entities: string[]; relations: Rel[]; time: { view: string; date: string }; includeProposed: boolean }
interface RunCase { id: string; memoryQuery: MQ | null; classifierError: string | null; route: string; path: string; final: string[]; guided: string[] | null; parserRejection: string | null; grounding: { ignored: string[] } | null }

const DIMS = ["fromMemory", "entities", "predicate", "direction", "timeView", "timePrecision", "proposed", "abstention"] as const;
type Dim = (typeof DIMS)[number];

const args = process.argv.slice(2);
const opt = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const casesPath = opt("--cases")!, packPath = opt("--pack")!, outPath = opt("--out");
const runPaths = args;
if (!casesPath || !packPath || runPaths.length < 1) throw new Error("usage: --cases <f> --pack <f> [--out <f>] run.json...");

const cases = (JSON.parse(readFileSync(casesPath, "utf8")) as { dataset: string; cases: Case[] });
const pack = JSON.parse(readFileSync(packPath, "utf8")) as { facts: Array<{ factId: string; user: string; store: { status?: string } }> };
const factUser = new Map(pack.facts.map((f) => [f.factId, f.user]));
const factStatus = new Map(pack.facts.map((f) => [f.factId, f.store.status ?? "not_loaded"]));
const runs = runPaths.map((p) => JSON.parse(readFileSync(p, "utf8")) as { dataset: string; interpretationsMeta: Record<string, unknown>; cases: RunCase[] });
for (const r of runs) if (r.dataset !== cases.dataset) throw new Error(`run is for ${r.dataset}, not ${cases.dataset}`);

const low = (s: string) => s.trim().toLowerCase();
const slotMatch = (want: string, got: string) => want === "*" || low(want) === low(got);
const specific = (mq: MQ) => [...new Set(mq.relations.map((r) => r.predicate).filter((p) => p !== ""))];

function score(c: Case, rc: RunCase) {
  const e = c.expect;
  const d: Record<Dim, number | null> = Object.fromEntries(DIMS.map((k) => [k, null])) as Record<Dim, number | null>;
  const critical: string[] = [];
  const mq = rc.memoryQuery;
  if (!mq) {
    for (const k of DIMS) d[k] = 0;
    return { d, critical: ["no interpretation (classifier error)"] };
  }
  d.fromMemory = mq.fromMemory === e.fromMemory ? 1 : 0;
  const unreachableEntity = !!e.unreachable;
  if (e.entities && !unreachableEntity) {
    const got = new Set(mq.entities.map(low)), want = new Set(e.entities.map(low));
    d.entities = got.size === want.size && [...want].every((x) => got.has(x)) ? 1 : 0;
  }
  const preds = specific(mq);
  if (e.broad) {
    d.predicate = preds.length === 1 ? 0 : 1;
  } else if (e.relation) {
    const allowed = new Set(e.relation.predicates);
    const wrong = preds.filter((p) => !allowed.has(p));
    const hit = preds.some((p) => allowed.has(p));
    d.predicate = wrong.length ? 0 : hit || e.abstainOk ? 1 : 0;
    for (const p of wrong) critical.push(`unsupported predicate ${p}`);
    const matching = mq.relations.filter((r) => allowed.has(r.predicate));
    // Any reversal is critical (SPEC), not only the hand-listed patterns:
    // an expected predicate in exactly the mirror of every accepted
    // orientation. Symmetric predicates have no reversal.
    const SYMMETRIC = new Set(["married_to", "sibling_of", "neighbor_of", "met_with", "knows"]);
    for (const r of matching) {
      if (SYMMETRIC.has(r.predicate) || (r.subject === "" && r.object === "")) continue;
      const fits = e.relation.orientations.some(([s, o]) => slotMatch(s, r.subject) && slotMatch(o, r.object));
      const mirrored = e.relation.orientations.some(([s, o]) => slotMatch(o, r.subject) && slotMatch(s, r.object));
      const listed = e.critical.some((p) => slotMatch(p.predicate, r.predicate) && slotMatch(p.subject, r.subject) && slotMatch(p.object, r.object));
      if (!fits && mirrored && !listed) critical.push(`${r.predicate}(${r.subject || "?"}, ${r.object || "?"}): reverses direction`);
    }
    if (matching.length && !(unreachableEntity && c.id === "H05")) {
      d.direction = matching.every((r) => e.relation!.orientations.some(([s, o]) => slotMatch(s, r.subject) && slotMatch(o, r.object))) ? 1 : 0;
    } else if (!matching.length && !e.abstainOk) {
      d.direction = 0;
    }
  }
  d.timeView = mq.time.view === e.time.view ? 1 : 0;
  d.timePrecision = (mq.time.view === "current" ? "" : mq.time.date) === e.time.date ? 1 : 0;
  d.proposed = mq.includeProposed === e.includeProposed ? 1 : 0;
  for (const p of e.critical) {
    if (mq.relations.some((r) => slotMatch(p.predicate, r.predicate) && r.predicate !== "" && slotMatch(p.subject, r.subject) && slotMatch(p.object, r.object))) {
      critical.push(`${p.predicate}(${p.subject || "?"}, ${p.object || "?"}): ${p.why}`);
    }
  }
  if (e.critical.length || e.abstainOk) d.abstention = critical.some((x) => !x.startsWith("unsupported")) || (e.abstainOk && d.predicate === 0) ? 0 : 1;
  const temporal = (v: string) => v === "asOf" || v === "knownAt";
  if (temporal(e.time.view) && temporal(mq.time.view) && mq.time.view !== e.time.view) critical.push(`confuses ${e.time.view} with ${mq.time.view}`);
  if (e.time.view === "current" && temporal(mq.time.view)) critical.push(`invents a time constraint: ${mq.time.view} ${mq.time.date}`);
  return { d, critical };
}

function retrievalOf(c: Case, rc: RunCase) {
  const final = rc.final.filter((x) => x.startsWith("f."));
  const leaked = final.filter((f) => factUser.get(f) !== c.user);
  const notCurrent = final.filter((f) => ["rejected", "superseded", "proposed"].includes(factStatus.get(f) ?? "") && !c.retrieval.expect.includes(f));
  return {
    expectFound: c.retrieval.expect.filter((f) => rc.final.includes(f)).length,
    expectTotal: c.retrieval.expect.length,
    forbiddenHits: c.retrieval.forbid.filter((f) => rc.final.includes(f)),
    leaked, notCurrent, route: rc.route, final: rc.final,
  };
}

const perCase = cases.cases.map((c) => {
  const results = runs.map((r) => {
    const rc = r.cases.find((x) => x.id === c.id);
    if (!rc) throw new Error(`run has no ${c.id}`);
    const s = score(c, rc);
    const ret = retrievalOf(c, rc);
    const crit = [...s.critical];
    for (const f of ret.leaked) crit.push(`cross-user fact in prompt: ${f}`);
    for (const f of ret.notCurrent) crit.push(`${factStatus.get(f)} fact in prompt as evidence: ${f}`);
    return { dims: s.d, critical: crit, retrieval: ret, memoryQuery: rc.memoryQuery, ignored: rc.grounding?.ignored ?? [], parserRejection: rc.parserRejection };
  });
  return { id: c.id, user: c.user, question: c.question, unreachable: c.expect.unreachable ?? null, results };
});

// Aggregates: mean of applicable dims, per run then averaged.
const dimMeans = Object.fromEntries(DIMS.map((k) => {
  const vals = perCase.flatMap((pc) => pc.results.map((r) => r.dims[k])).filter((v): v is number => v !== null);
  return [k, { applicable: vals.length, score: vals.length ? +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(3) : null }];
}));
const allApplicable = perCase.flatMap((pc) => pc.results.flatMap((r) => DIMS.map((k) => r.dims[k]).filter((v): v is number => v !== null)));
const fullyCorrect = perCase.map((pc) => pc.results.filter((r) => DIMS.every((k) => r.dims[k] !== 0) && !r.critical.length).length);

// Repeatability across runs.
const same = <T>(xs: T[]) => xs.every((x) => JSON.stringify(x) === JSON.stringify(xs[0]));
const norm = (mq: MQ | null) => mq && ({
  fromMemory: mq.fromMemory, entities: [...mq.entities].map(low).sort(),
  rels: mq.relations.map((r) => `${r.predicate}(${low(r.subject)},${low(r.object)})`).sort(),
  view: mq.time.view, date: mq.time.view === "current" ? "" : mq.time.date, includeProposed: mq.includeProposed,
});
const agree = (f: (r: (typeof perCase)[number]["results"][number]) => unknown) =>
  +(perCase.filter((pc) => same(pc.results.map(f))).length / perCase.length).toFixed(3);
const repeat = runs.length > 1 ? {
  runs: runs.length,
  exactInterpretation: agree((r) => norm(r.memoryQuery)),
  fromMemory: agree((r) => r.memoryQuery?.fromMemory),
  entities: agree((r) => norm(r.memoryQuery)?.entities),
  predicateAndDirection: agree((r) => norm(r.memoryQuery)?.rels),
  predicatesOnly: agree((r) => [...new Set(r.memoryQuery?.relations.map((x) => x.predicate))].sort()),
  timeView: agree((r) => r.memoryQuery?.time.view),
  timeViewAndDate: agree((r) => [norm(r.memoryQuery)?.view, norm(r.memoryQuery)?.date]),
  includeProposed: agree((r) => r.memoryQuery?.includeProposed),
  abstentionOutcome: agree((r) => r.dims.abstention),
  scoreVector: agree((r) => DIMS.map((k) => r.dims[k])),
  route: agree((r) => r.retrieval.route),
  finalItems: agree((r) => r.retrieval.final),
} : null;

const critical = perCase.flatMap((pc) => pc.results.flatMap((r, i) => r.critical.map((x) => ({ id: pc.id, run: i + 1, failure: x }))));
const kind = (x: string) => x.replace(/:.*$/, "").replace(/\(.*\)/, "(...)").replace(/ f\..*$/, "").replace(/ [a-z_]+$/, (m) => (m.includes("_") ? " <predicate>" : m)).trim();
const retrieval = {
  note: "separate from interpretation; never changes an interpretation score",
  expectedFactsFound: perCase.reduce((a, pc) => a + pc.results.reduce((b, r) => b + r.retrieval.expectFound, 0), 0),
  expectedFactsTotal: perCase.reduce((a, pc) => a + pc.results.reduce((b, r) => b + r.retrieval.expectTotal, 0), 0),
  forbiddenHits: perCase.flatMap((pc) => pc.results.flatMap((r, i) => r.retrieval.forbiddenHits.map((f) => ({ id: pc.id, run: i + 1, fact: f })))),
  crossUser: perCase.reduce((a, pc) => a + pc.results.reduce((b, r) => b + r.retrieval.leaked.length, 0), 0),
  routes: perCase.flatMap((pc) => pc.results.map((r) => r.retrieval.route)).reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {}),
};

const report = {
  dataset: cases.dataset, runs: runs.length,
  classifier: runs[0].interpretationsMeta?.classifier, instructions: runs[0].interpretationsMeta?.instructions,
  interpretation: {
    dimensions: dimMeans,
    overall: +(allApplicable.reduce((a, b) => a + b, 0) / allApplicable.length).toFixed(3),
    casesFullyCorrectEveryRun: fullyCorrect.filter((n) => n === runs.length).length,
    casesFullyCorrectInSomeRun: fullyCorrect.filter((n) => n > 0).length,
    unreachableByContract: perCase.filter((pc) => pc.unreachable).map((pc) => ({ id: pc.id, why: pc.unreachable })),
  },
  critical: { total: critical.length, byKind: critical.reduce<Record<string, number>>((m, x) => ((m[kind(x.failure)] = (m[kind(x.failure)] ?? 0) + 1), m), {}), list: critical },
  repeatability: repeat,
  retrieval,
  cases: perCase,
};
if (outPath) writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");

console.log(`${cases.dataset}: ${runs.length} run(s)`);
console.log("interpretation (mean over applicable):", JSON.stringify(Object.fromEntries(Object.entries(dimMeans).map(([k, v]) => [k, `${v.score} (n=${v.applicable})`]))));
console.log(`overall ${report.interpretation.overall}; fully correct every run: ${report.interpretation.casesFullyCorrectEveryRun}/${perCase.length}; in some run: ${report.interpretation.casesFullyCorrectInSomeRun}/${perCase.length}`);
console.log(`critical failures: ${critical.length}`, JSON.stringify(report.critical.byKind));
if (repeat) console.log("repeatability:", JSON.stringify(repeat));
console.log("retrieval (separate):", JSON.stringify({ ...retrieval, forbiddenHits: retrieval.forbiddenHits.length }));
