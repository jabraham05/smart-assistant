// Embedding snapshot for the corpus: one vector per turn and per query,
// stored as base64 float32 (pgvector's own precision, so nothing is lost on
// insert). Each entry carries the sha256 of the exact text it embeds, so an
// edited turn or query with a stale vector is caught instead of scored.
// Runs never regenerate vectors; embed.ts is the explicit operation that
// does, and it rewrites this file one entry per line so the git diff shows
// exactly which vectors changed.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Corpus } from "./corpus.js";

export const ENCODING = "float32-le-base64";

export interface EmbeddingEntry {
  id: string;
  sha256: string;
  vector: string;
}
export interface EmbeddingsFile {
  schemaVersion: number;
  corpusVersion: string;
  model: string;
  ollamaDigest: string;
  dimensions: number;
  encoding: string;
  prefixes?: { query: string; document: string };
  turns: EmbeddingEntry[];
  queries: EmbeddingEntry[];
}
export interface LoadedEmbeddings {
  file: EmbeddingsFile;
  turn: Map<string, number[]>;
  query: Map<string, number[]>;
}

export const textSha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

export function encodeVector(v: number[]): string {
  return Buffer.from(new Float32Array(v).buffer).toString("base64");
}

export function decodeVector(b64: string): number[] {
  const buf = Buffer.from(b64, "base64");
  if (buf.length % 4 !== 0) throw new Error("vector byte length is not a multiple of 4");
  const out = new Array<number>(buf.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

export function embeddingsPath(corpus: Corpus): string {
  return join(corpus.dir, "embeddings.json");
}

export function readEmbeddingsFile(corpus: Corpus): EmbeddingsFile | null {
  const p = embeddingsPath(corpus);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as EmbeddingsFile) : null;
}

// Every mismatch is an error: wrong model, digest, dimensions or encoding;
// a missing, extra or duplicated entry; text changed since it was embedded;
// a vector of the wrong length or with non-finite values.
export function validateEmbeddings(corpus: Corpus, file: EmbeddingsFile | null): string[] {
  if (!file) return ["embeddings.json is missing: run the explicit regeneration (npm run evaluation:embed)"];
  const e: string[] = [];
  const m = corpus.manifest.embedding;
  if (file.schemaVersion !== corpus.manifest.schemaVersion || file.corpusVersion !== corpus.manifest.corpusVersion) {
    e.push("embeddings.json: schemaVersion/corpusVersion do not match manifest.json");
  }
  if (file.model !== m.model) e.push(`embeddings.json: model ${file.model} != manifest ${m.model}`);
  if (file.ollamaDigest !== m.ollamaDigest) e.push(`embeddings.json: ollamaDigest ${file.ollamaDigest} != manifest ${m.ollamaDigest}`);
  if (file.dimensions !== m.dimensions) e.push(`embeddings.json: dimensions ${file.dimensions} != manifest ${m.dimensions}`);
  if (file.encoding !== ENCODING) e.push(`embeddings.json: encoding ${file.encoding} != ${ENCODING}`);
  if (JSON.stringify(file.prefixes ?? null) !== JSON.stringify(m.prefixes ?? null)) {
    e.push(`embeddings.json: prefixes ${JSON.stringify(file.prefixes ?? null)} != manifest ${JSON.stringify(m.prefixes ?? null)}`);
  }
  const check = (kind: string, entries: EmbeddingEntry[], expected: Map<string, string>) => {
    const seen = new Set<string>();
    for (const x of entries) {
      if (seen.has(x.id)) { e.push(`embeddings.json: duplicate ${kind} ${x.id}`); continue; }
      seen.add(x.id);
      const text = expected.get(x.id);
      if (text === undefined) { e.push(`embeddings.json: ${kind} ${x.id} is not in the corpus`); continue; }
      if (x.sha256 !== textSha(text)) e.push(`embeddings.json: ${kind} ${x.id} text changed since it was embedded (regenerate)`);
      let v: number[];
      try { v = decodeVector(x.vector); } catch (err) { e.push(`embeddings.json: ${kind} ${x.id}: ${String(err)}`); continue; }
      if (v.length !== m.dimensions) e.push(`embeddings.json: ${kind} ${x.id} has ${v.length} dimensions, manifest pins ${m.dimensions}`);
      if (!v.every(Number.isFinite)) e.push(`embeddings.json: ${kind} ${x.id} has non-finite values`);
    }
    for (const id of expected.keys()) if (!seen.has(id)) e.push(`embeddings.json: ${kind} ${id} has no vector (regenerate)`);
  };
  check("turn", file.turns ?? [], new Map(corpus.turns.map((t) => [t.id, t.content])));
  check("query", file.queries ?? [], new Map(corpus.queries.map((q) => [q.id, q.text])));
  return e;
}

export function loadEmbeddings(corpus: Corpus): LoadedEmbeddings {
  const file = readEmbeddingsFile(corpus);
  const errors = validateEmbeddings(corpus, file);
  if (errors.length) throw new Error(`embeddings invalid:\n  ${errors.join("\n  ")}`);
  return {
    file: file!,
    turn: new Map(file!.turns.map((x) => [x.id, decodeVector(x.vector)])),
    query: new Map(file!.queries.map((x) => [x.id, decodeVector(x.vector)])),
  };
}

export function writeEmbeddingsFile(path: string, f: EmbeddingsFile): void {
  const header = { ...f } as Partial<EmbeddingsFile>;
  delete header.turns;
  delete header.queries;
  const lines = ["{"];
  for (const [k, v] of Object.entries(header)) lines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  const block = (name: string, xs: EmbeddingEntry[], last: boolean) => {
    lines.push(`  ${JSON.stringify(name)}: [`);
    xs.forEach((x, i) => lines.push(`    ${JSON.stringify(x)}${i < xs.length - 1 ? "," : ""}`));
    lines.push(`  ]${last ? "" : ","}`);
  };
  block("turns", f.turns, false);
  block("queries", f.queries, true);
  lines.push("}");
  writeFileSync(path, lines.join("\n") + "\n");
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
