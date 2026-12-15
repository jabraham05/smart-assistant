// Explicit embedding regeneration: `npm run evaluation:embed`.
//
// The only code path that calls Ollama. It embeds every turn and query with
// the same function production uses (src/lib/ollama-embeddings.ts), refuses
// if the installed model's digest or output dimensions differ from
// manifest.json (pass --accept-model to deliberately adopt a new model,
// which rewrites the manifest pin), and prints a drift report against the
// previous snapshot. Review the report and the git diff of embeddings.json;
// a changed vector changes the baseline.
//
// Env: OLLAMA_HOST (default http://localhost:11434).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { embedTexts } from "../src/lib/ollama-embeddings.js";
import type { Config } from "../src/config.js";
import { loadCorpus, validateCorpus } from "./corpus.js";
import {
  ENCODING, cosine, decodeVector, embeddingsPath, encodeVector, readEmbeddingsFile, textSha, writeEmbeddingsFile,
  type EmbeddingEntry,
} from "./embeddings.js";

const acceptModel = process.argv.includes("--accept-model");
const ollamaHost = process.env.OLLAMA_HOST || "http://localhost:11434";

async function installedDigest(model: string): Promise<string> {
  const res = await fetch(`${ollamaHost}/api/tags`);
  if (!res.ok) throw new Error(`ollama /api/tags failed: ${res.status}`);
  const data = (await res.json()) as { models: Array<{ name: string; digest: string }> };
  const want = model.includes(":") ? model : `${model}:latest`;
  const m = data.models.find((x) => x.name === want);
  if (!m) throw new Error(`model ${want} is not installed in ${ollamaHost}`);
  return m.digest;
}

async function main() {
  const corpus = loadCorpus();
  const errors = validateCorpus(corpus, { denylist: [] });
  if (errors.length) throw new Error(`corpus invalid, fix it before embedding:\n  ${errors.join("\n  ")}`);
  const pin = corpus.manifest.embedding;
  const digest = await installedDigest(pin.model);
  if (digest !== pin.ollamaDigest && !acceptModel) {
    throw new Error(`installed ${pin.model} digest ${digest} != manifest ${pin.ollamaDigest}. `
      + "Refusing to mix models; pass --accept-model to adopt the installed one deliberately.");
  }
  const config = { ollamaHost, embeddingModel: pin.model } as Config;
  const embedAll = async (texts: string[]) => {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 32) out.push(...(await embedTexts(config, texts.slice(i, i + 32))));
    return out;
  };
  const pre = pin.prefixes ?? { query: "", document: "" };
  if (pin.prefixes) console.log(`task prefixes: query ${JSON.stringify(pre.query)}, document ${JSON.stringify(pre.document)}`);
  const turnVecs = await embedAll(corpus.turns.map((t) => pre.document + t.content));
  const queryVecs = await embedAll(corpus.queries.map((q) => pre.query + q.text));
  const dims = new Set([...turnVecs, ...queryVecs].map((v) => v.length));
  if (dims.size !== 1) throw new Error(`model returned mixed dimensions: ${[...dims].join(", ")}`);
  const [dim] = dims;
  if (dim !== pin.dimensions && !acceptModel) throw new Error(`model returned ${dim} dimensions, manifest pins ${pin.dimensions}`);

  const entries = (ids: string[], texts: string[], vecs: number[][]): EmbeddingEntry[] =>
    ids.map((id, i) => ({ id, sha256: textSha(texts[i]), vector: encodeVector(vecs[i]) }));
  const next = {
    schemaVersion: corpus.manifest.schemaVersion,
    corpusVersion: corpus.manifest.corpusVersion,
    model: pin.model,
    ollamaDigest: digest,
    dimensions: dim,
    encoding: ENCODING,
    ...(pin.prefixes ? { prefixes: pin.prefixes } : {}),
    turns: entries(corpus.turns.map((t) => t.id), corpus.turns.map((t) => t.content), turnVecs),
    queries: entries(corpus.queries.map((q) => q.id), corpus.queries.map((q) => q.text), queryVecs),
  };

  // Drift report against the previous snapshot.
  const prev = readEmbeddingsFile(corpus);
  if (!prev) console.log("no previous embeddings.json: writing the first snapshot");
  else {
    const old = new Map([...prev.turns.map((x) => [`turn ${x.id}`, x] as const), ...prev.queries.map((x) => [`query ${x.id}`, x] as const)]);
    const cur = new Map([...next.turns.map((x) => [`turn ${x.id}`, x] as const), ...next.queries.map((x) => [`query ${x.id}`, x] as const)]);
    let identical = 0, minCos = 1, worst = "";
    const added: string[] = [], removed: string[] = [], retexted: string[] = [];
    for (const [k, x] of cur) {
      const o = old.get(k);
      if (!o) { added.push(k); continue; }
      if (o.sha256 !== x.sha256) { retexted.push(k); continue; }
      if (o.vector === x.vector) { identical++; continue; }
      const c = cosine(decodeVector(o.vector), decodeVector(x.vector));
      if (c < minCos) { minCos = c; worst = k; }
    }
    for (const k of old.keys()) if (!cur.has(k)) removed.push(k);
    const drifted = cur.size - identical - added.length - retexted.length;
    console.log(`model ${prev.model}@${prev.ollamaDigest.slice(0, 12)} -> ${next.model}@${digest.slice(0, 12)}, dims ${prev.dimensions} -> ${dim}`);
    console.log(`identical vectors: ${identical}; drifted (same text): ${drifted}${drifted ? ` (lowest cosine ${minCos.toFixed(6)} at ${worst})` : ""}`);
    console.log(`added: ${added.length ? added.join(", ") : "none"}; removed: ${removed.length ? removed.join(", ") : "none"}; text changed: ${retexted.length ? retexted.join(", ") : "none"}`);
  }
  writeEmbeddingsFile(embeddingsPath(corpus), next);
  if (acceptModel && (digest !== pin.ollamaDigest || dim !== pin.dimensions)) {
    const manifest = { ...corpus.manifest, embedding: { ...pin, ollamaDigest: digest, dimensions: dim } };
    writeFileSync(join(corpus.dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    console.log("manifest.json embedding pin updated (--accept-model): the baseline must be re-run and re-reviewed");
  }
  console.log(`wrote ${next.turns.length} turn and ${next.queries.length} query vectors`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
