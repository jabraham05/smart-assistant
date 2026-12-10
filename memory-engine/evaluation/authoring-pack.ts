// The held-out set's authoring pack (run.ts --dump-relation-store <dir>).
//
// What a question author needs to write DEFENSIBLE expected answers - and
// nothing from v1's evaluation:
//   - the fixture fact catalog (anonymized placeholders, as committed),
//   - each fact as the relation store holds it after the load: status,
//     valid time, transaction time, the rendered text retrieval returns,
//   - the endpoint entities with their aliases, and each user's predicate
//     vocabulary,
//   - each fact's source turns (what the user actually said).
// Deliberately absent: v1 queries, relevance labels, run results,
// thresholds, baselines and tuning notes. run.ts writes this and exits
// before any query is run.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { relationsById, type RelationFact } from "../src/retrieval/evidence.js";
import { renderFact } from "../src/retrieval/retrieve.js";
import type { Corpus } from "./corpus.js";

export async function writeAuthoringPack(
  dir: string, corpus: Corpus, today: string, reader: pg.Pool,
  relationOfFact: Map<string, string>, skipped: Array<{ fact: string; reason: string }>,
): Promise<void> {
  const users = corpus.users.map((u) => u.id);
  const stored = new Map<string, RelationFact>();
  for (const user of users) {
    const ids = corpus.facts.filter((f) => f.user === user && relationOfFact.has(f.id)).map((f) => relationOfFact.get(f.id)!);
    for (const r of await relationsById(reader, user, ids)) stored.set(r.id, r);
  }
  const { rows: entityRows } = await reader.query<{ id: string; name: string; aliases: string[] | null; type: string }>(
    `SELECT DISTINCT e.id::text, e.name, e.aliases, e.type FROM entities e
       JOIN memory_relations r ON e.id IN (r.subject_entity_id, r.object_entity_id)
      WHERE e.merged_into IS NULL AND NOT (e.metadata ? 'selfUserId') ORDER BY e.name`,
  );
  const { rows: endpointRows } = await reader.query<{ user_id: string; id: string }>(
    `SELECT DISTINCT r.user_id, e.id::text FROM memory_relations r
       JOIN entities e ON e.id IN (r.subject_entity_id, r.object_entity_id)
      WHERE e.merged_into IS NULL AND NOT (e.metadata ? 'selfUserId')`,
  );
  const usersOf = new Map<string, string[]>();
  for (const r of endpointRows) usersOf.set(r.id, [...(usersOf.get(r.id) ?? []), r.user_id].sort());

  const facts = corpus.facts.map((f) => {
    const relId = relationOfFact.get(f.id);
    const r = relId ? stored.get(relId) : undefined;
    return {
      factId: f.id,
      user: f.user,
      fixture: { summary: f.summary, relation: f.relation, status: f.status, recordedAt: f.recordedAt, ...(f.note ? { note: f.note } : {}) },
      store: r
        ? {
            text: renderFact(r), subject: r.subjectIsSelf ? "(the user)" : r.subject, predicate: r.predicate,
            object: r.objectIsSelf ? "(the user)" : r.object, properties: r.properties, status: r.status,
            validFrom: r.validFrom, validUntil: r.validUntil, acceptedAt: r.acceptedAt, closedAt: r.closedAt,
          }
        : { notLoaded: skipped.find((s) => s.fact === f.id)?.reason ?? "not loaded" },
      sourceTurns: f.sourceTurns.map((t) => {
        const turn = corpus.turnById.get(t);
        return turn ? { id: t, at: turn.createdAt, role: turn.role, grounding: turn.grounding, content: turn.content } : { id: t };
      }),
    };
  });
  const vocabulary = Object.fromEntries(users.map((u) => [u, [...new Set(
    facts.filter((f) => f.user === u && "predicate" in f.store && f.store.status !== "rejected").map((f) => (f.store as { predicate: string }).predicate),
  )].sort()]));
  const entities = entityRows.map((e) => ({ name: e.name, aliases: e.aliases ?? [], type: e.type, endpointOfUsers: usersOf.get(e.id) ?? [] }));

  const pack = {
    kind: "memory-authoring-pack",
    corpusVersion: corpus.manifest.corpusVersion,
    note: "Fixture data is placeholder-only. Contains no v1 queries, labels, results, thresholds or tuning notes.",
    today,
    timeSemantics: {
      current: "status active",
      asOf: "valid time: true in the world at the instant, or at any time in a named year/month; a fact with no validFrom counts from acceptedAt",
      knownAt: "transaction time: accepted at or before the instant (or before the period's end) and not closed before it",
    },
    users: corpus.users.map((u) => ({ id: u.id, displayName: u.displayName })),
    vocabulary, entities, facts,
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pack.json"), JSON.stringify(pack, null, 2) + "\n");

  const md: string[] = [
    `# Memory authoring pack - corpus ${pack.corpusVersion}`,
    "",
    "For writing the held-out Planner interpretation set. Placeholder data only.",
    "This pack contains **no v1 questions, labels, results, thresholds or tuning notes**, and should be",
    "used without them. Corpus \"today\": " + today + ".",
    "",
    "Time semantics: " + Object.entries(pack.timeSemantics).map(([k, v]) => `**${k}** - ${v}`).join("; ") + ".",
    "",
  ];
  for (const u of pack.users) {
    md.push(`## ${u.id} (${u.displayName})`, "", `Predicates: ${vocabulary[u.id].join(", ") || "(none)"}`, "",
      "| fact | stored as (what retrieval returns) | status | valid from - until | accepted - closed |", "|---|---|---|---|---|");
    for (const f of facts.filter((x) => x.user === u.id)) {
      const s = f.store as Record<string, unknown>;
      const d = (x: unknown) => (typeof x === "string" ? x.slice(0, 10) : "");
      md.push("notLoaded" in s
        ? `| ${f.factId} | *not loaded: ${s.notLoaded}* (${f.fixture.summary}) | ${f.fixture.status} | | |`
        : `| ${f.factId} | ${String(s.text).replace(/\|/g, "\\|")} | ${s.status} | ${d(s.validFrom)} - ${d(s.validUntil)} | ${d(s.acceptedAt)} - ${d(s.closedAt)} |`);
    }
    md.push("");
  }
  md.push("## Entities (relation endpoints)", "", "| name | aliases | type | endpoint of |", "|---|---|---|---|");
  for (const e of entities) md.push(`| ${e.name} | ${e.aliases.join(", ")} | ${e.type} | ${e.endpointOfUsers.join(", ")} |`);
  md.push("", "Each fact's source turns and fixture notes are in pack.json.", "");
  writeFileSync(join(dir, "README.md"), md.join("\n"));
}
