// Interpretation quality, reported SEPARATELY from retrieval quality: did
// the classifier read the question correctly, independent of what
// retrieval then did with that reading? Otherwise a bad interpretation and
// a bad retrieval implementation are indistinguishable.
//
// Scored only against labels the corpus already has - nothing new is
// labelled here:
//   time        the query's asOf/knownAt (else current)
//   proposals   includeProposed is wanted iff a relevant fact is proposed
//   predicates  a hinted predicate is right iff it is the predicate of one
//               of the query's relevant facts
// Everything is computed on the classifier's RAW output; the parser's and
// the grounding's refusals are counted on their own.
import type { Corpus } from "./corpus.js";

export interface InterpretedQuery {
  id: string;
  memoryQuery: Record<string, unknown> | null; // the classifier's raw memoryQuery
  classifierMultiTurn: boolean | null;
  classifierError: string | null;
  // not_memory | guided_rejected | quick | agent_guided | agent_classifier
  route: string;
  path: "agent" | "quick";
  parserRejection: string | null;
  grounding: {
    view: unknown;
    includeProposed: boolean;
    bridges: Array<{ predicate: string; lexemes: string[]; subject: string | null; object: string | null; symmetric: boolean }>;
    entities: Array<{ id: string; mention: string; lexemes: string[] }>;
    ignored: string[];
  } | null;
  firstPass: string[]; // corpus ids
  guided: string[] | null;
  final: string[]; // what the prompt gets
}

const tally = (xs: string[]) => {
  const out: Record<string, number> = {};
  for (const x of [...xs].sort()) out[x] = (out[x] ?? 0) + 1;
  return out;
};
// "predicate sponsors: not in ..." -> "predicate: not in ..."; names elided.
const reasonKind = (r: string) => r.replace(/"[^"]*"/g, "…").replace(/^predicate [a-z0-9_]+:/, "predicate:").replace(/^name …:/, "name:");
const ratio = (n: number, d: number) => (d ? Math.round((n / d) * 1e4) / 1e4 : null);
const DATE_TOLERANCE_DAYS = 45;

export function interpretationQuality(corpus: Corpus, list: InterpretedQuery[], today: string) {
  const qById = new Map(corpus.queries.map((q) => [q.id, q]));
  const userPredicates = new Map<string, Set<string>>();
  for (const f of corpus.facts) {
    if (f.status === "rejected") continue;
    if (!userPredicates.has(f.user)) userPredicates.set(f.user, new Set());
    userPredicates.get(f.user)!.add(f.relation.predicate);
  }

  let present = 0, fromMemory = 0;
  const time = { labelled: 0, viewCorrectOnLabelled: 0, dateWithinTolerance: 0, unlabelled: 0, spuriousTemporal: 0 };
  const precisionStated: Record<string, number> = {};
  const proposals = { tp: 0, fp: 0, fn: 0, tn: 0 };
  const predicates = { hints: 0, correct: 0, answerable: 0, answerableHit: 0 };
  for (const it of list) {
    const q = qById.get(it.id)!;
    const mq = it.memoryQuery as {
      fromMemory?: unknown; includeProposed?: unknown; time?: { view?: unknown; date?: unknown };
      relations?: Array<{ predicate?: unknown }>;
    } | null;
    if (!mq) continue;
    present++;
    if (mq.fromMemory === true) fromMemory++;

    const oracleView = q.asOf ? "asOf" : q.knownAt ? "knownAt" : "current";
    const oracleDate = q.asOf ?? q.knownAt ?? null;
    const view = mq.time?.view;
    if (oracleView === "current") {
      time.unlabelled++;
      if (view === "asOf" || view === "knownAt") time.spuriousTemporal++;
    } else {
      time.labelled++;
      if (view === oracleView) {
        time.viewCorrectOnLabelled++;
        // The labelled instant must fall in the period the interpretation
        // stated (a year or month), or within the tolerance of a stated day.
        const stated = typeof mq.time?.date === "string" ? mq.time.date : "";
        const kind = /^\d{4}$/.test(stated) ? "year" : /^\d{4}-\d{2}$/.test(stated) ? "month" : /^\d{4}-\d{2}-\d{2}$/.test(stated) ? "day" : "invalid";
        precisionStated[kind] = (precisionStated[kind] ?? 0) + 1;
        const label = oracleDate ? Date.parse(`${oracleDate.slice(0, 10)}T12:00:00Z`) : NaN;
        let ok = false;
        if (!Number.isNaN(label) && kind === "day") {
          ok = Math.abs(Date.parse(`${stated}T12:00:00Z`) - label) <= DATE_TOLERANCE_DAYS * 86_400_000;
        } else if (!Number.isNaN(label) && (kind === "year" || kind === "month")) {
          const [y, m] = stated.split("-").map(Number);
          const start = kind === "year" ? Date.UTC(y, 0, 1) : Date.UTC(y, m - 1, 1);
          const end = kind === "year" ? Date.UTC(y + 1, 0, 1) : Date.UTC(y, m, 1);
          ok = label >= start && label < end;
        }
        if (ok) time.dateWithinTolerance++;
      }
    }

    const wantsProposed = Object.keys(q.relevant).some((id) => corpus.factById.get(id)?.status === "proposed");
    const asked = mq.includeProposed === true;
    proposals[asked ? (wantsProposed ? "tp" : "fp") : wantsProposed ? "fn" : "tn"]++;

    const relevantPreds = new Set(Object.keys(q.relevant).map((id) => corpus.factById.get(id)?.relation.predicate).filter((p): p is string => !!p));
    const hinted = (mq.relations ?? []).map((r) => r.predicate).filter((p): p is string => typeof p === "string" && p !== "");
    predicates.hints += hinted.length;
    predicates.correct += hinted.filter((p) => relevantPreds.has(p)).length;
    const vocab = userPredicates.get(q.user) ?? new Set<string>();
    if ([...relevantPreds].some((p) => vocab.has(p))) {
      predicates.answerable++;
      if (hinted.some((p) => relevantPreds.has(p))) predicates.answerableHit++;
    }
  }

  const byCategory: Record<string, Record<string, number>> = {};
  for (const it of list) {
    const cat = qById.get(it.id)!.category;
    byCategory[cat] = byCategory[cat] ?? {};
    byCategory[cat][it.route] = (byCategory[cat][it.route] ?? 0) + 1;
  }
  return {
    note: "classifier interpretation scored against existing corpus labels only; separate from retrieval quality",
    corpusToday: today,
    queries: list.length,
    classifierErrors: list.filter((x) => x.classifierError).length,
    memoryQueryPresent: present,
    fromMemoryRate: ratio(fromMemory, present),
    parser: { rejected: list.filter((x) => x.parserRejection).length, reasons: tally(list.flatMap((x) => (x.parserRejection ? [reasonKind(x.parserRejection)] : []))) },
    grounding: {
      searches: list.filter((x) => x.grounding).length,
      bridgesApplied: list.reduce((a, x) => a + (x.grounding?.bridges.length ?? 0), 0),
      entitiesResolved: list.reduce((a, x) => a + (x.grounding?.entities.length ?? 0), 0),
      ignored: tally(list.flatMap((x) => (x.grounding?.ignored ?? []).map(reasonKind))),
    },
    time: {
      ...time,
      viewAccuracyOnLabelled: ratio(time.viewCorrectOnLabelled, time.labelled),
      dateWithinToleranceOnLabelled: ratio(time.dateWithinTolerance, time.labelled),
      dateToleranceDays: DATE_TOLERANCE_DAYS,
      dateRule: "label inside the stated year/month, or within dateToleranceDays of a stated day",
      precisionStatedOnCorrectView: precisionStated,
      spuriousTemporalRate: ratio(time.spuriousTemporal, time.unlabelled),
    },
    includeProposed: { ...proposals, precision: ratio(proposals.tp, proposals.tp + proposals.fp), recall: ratio(proposals.tp, proposals.tp + proposals.fn) },
    predicates: {
      ...predicates,
      precision: ratio(predicates.correct, predicates.hints),
      recallOnAnswerable: ratio(predicates.answerableHit, predicates.answerable),
    },
    routes: tally(list.map((x) => x.route)),
    paths: tally(list.map((x) => x.path)),
    routesByCategory: byCategory,
  };
}
