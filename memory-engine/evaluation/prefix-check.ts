// WP5b R2 sanity check: v1 and v2 snapshots load under their own manifests,
// a v2 snapshot is refused under a prefix-less pin, and the prefixed vectors
// actually differ from the raw ones (same text, same model).
//   npx tsx evaluation/prefix-check.ts
import { cosine, decodeVector, readEmbeddingsFile, validateEmbeddings } from "./embeddings.js";
import { corpusDir, loadCorpus } from "./corpus.js";

const v1 = loadCorpus(corpusDir("v1"));
const v2 = loadCorpus(corpusDir("v2"));
console.log("v1 embedding errors:", validateEmbeddings(v1, readEmbeddingsFile(v1)).length);
console.log("v2 embedding errors:", validateEmbeddings(v2, readEmbeddingsFile(v2)).length);
const stripped = { ...v2, manifest: { ...v2.manifest, embedding: { ...v2.manifest.embedding, prefixes: undefined } } };
console.log("v2 snapshot under a prefix-less pin is refused:", validateEmbeddings(stripped, readEmbeddingsFile(v2)).some((e) => e.includes("prefixes")));
const a = readEmbeddingsFile(v1)!, b = readEmbeddingsFile(v2)!;
const cos = a.turns.map((t, i) => cosine(decodeVector(t.vector), decodeVector(b.turns[i].vector)));
cos.sort((x, y) => x - y);
console.log(`turn v1 vs v2 cosine: min ${cos[0].toFixed(3)} median ${cos[cos.length >> 1].toFixed(3)} max ${cos[cos.length - 1].toFixed(3)}`);
