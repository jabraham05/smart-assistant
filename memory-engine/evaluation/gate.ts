// The relevance gate agent-service applies to memory-engine /search results
// before injecting them into the prompt (context_builder.py ->
// memory_client.is_relevant_memory). The baseline measures what reaches the
// prompt, so the harness applies the same gate.
//
// This is a port, not an import (the gate is Python). To keep it honest,
// readProductionGate() reads the gate's defaults and the exact source text
// of is_relevant_memory from agent-service, and the runner refuses to run
// if they differ from what manifest.json pins. A changed gate means a
// changed system under test: re-review this port and bump the corpus
// version's baseline, don't silently compare across it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface GateRow {
  rrf_score: number;
  keyword_overlap_count: number;
  query_lexeme_count: number;
}

// Port of memory_client.is_relevant_memory.
export function isRelevantMemory(row: GateRow, minScore: number, minKeywordOverlap: number): boolean {
  if (row.rrf_score < minScore) return false;
  if (row.query_lexeme_count > 0 && row.keyword_overlap_count < minKeywordOverlap) return false;
  return true;
}

export interface ProductionGate {
  minScore: number;
  minKeywordOverlap: number;
  topK: number;
  isRelevantMemorySha256: string;
}

function extractPythonFunction(source: string, name: string): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.startsWith(`def ${name}(`));
  if (start < 0) throw new Error(`agent-service: def ${name} not found`);
  let end = start + 1;
  while (end < lines.length && (lines[end] === "" || /^\s/.test(lines[end]))) end++;
  while (end > start + 1 && lines[end - 1] === "") end--;
  return lines.slice(start, end).join("\n");
}

function match(source: string, re: RegExp, what: string): string {
  const m = source.match(re);
  if (!m) throw new Error(`agent-service: could not find ${what}`);
  return m[1];
}

export function readProductionGate(repoRoot: string): ProductionGate {
  const config = readFileSync(join(repoRoot, "agent-service", "src", "config.py"), "utf8");
  const client = readFileSync(join(repoRoot, "agent-service", "src", "memory_client.py"), "utf8");
  return {
    minScore: Number(match(config, /"MEMORY_MIN_RELEVANCE_SCORE",\s*([0-9.]+)\)/, "MEMORY_MIN_RELEVANCE_SCORE default")),
    minKeywordOverlap: Number(match(config, /"MEMORY_MIN_KEYWORD_OVERLAP",\s*([0-9]+)\)/, "MEMORY_MIN_KEYWORD_OVERLAP default")),
    topK: Number(match(client, /def search_memory\([^)]*top_k:\s*int\s*=\s*([0-9]+)/, "search_memory top_k default")),
    isRelevantMemorySha256: createHash("sha256").update(extractPythonFunction(client, "is_relevant_memory")).digest("hex"),
  };
}

export function gateDrift(pinned: { topK: number; gate: { minScore: number; minKeywordOverlap: number; isRelevantMemorySha256: string } }, live: ProductionGate): string[] {
  const out: string[] = [];
  if (live.minScore !== pinned.gate.minScore) out.push(`MEMORY_MIN_RELEVANCE_SCORE default is ${live.minScore}, manifest pins ${pinned.gate.minScore}`);
  if (live.minKeywordOverlap !== pinned.gate.minKeywordOverlap) out.push(`MEMORY_MIN_KEYWORD_OVERLAP default is ${live.minKeywordOverlap}, manifest pins ${pinned.gate.minKeywordOverlap}`);
  if (live.topK !== pinned.topK) out.push(`search_memory top_k default is ${live.topK}, manifest pins ${pinned.topK}`);
  if (live.isRelevantMemorySha256 !== pinned.gate.isRelevantMemorySha256) {
    out.push(`is_relevant_memory source changed (sha256 ${live.isRelevantMemorySha256.slice(0, 12)}, manifest pins ${pinned.gate.isRelevantMemorySha256.slice(0, 12)}): re-review gate.ts`);
  }
  return out;
}
