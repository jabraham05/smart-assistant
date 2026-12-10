"""Runs the REAL classifier over the memory-retrieval corpus questions,
offline, with the memoryQuery feature on - the Planner benchmark's middle
stage:

  1. memory-engine harness:  --mode v2 --dump-first-pass first-pass.json
  2. this script:            first-pass.json -> interpretations.json
  3. memory-engine harness:  --mode v2 --interpretations interpretations.json

Each question goes through the production path as closely as offline
allows: the fast-tier memory pool is selected from the first-pass items
with context_builder._select_pool, the fast prompt is built with
context_builder._build_prompt (clock frozen at the corpus "today"), and the
model is called through respond._call_ollama with the extended schema, then
respond._normalize_output. Differences from live, recorded in the output:
the persona is a placeholder (live reads it from the database), there is no
user card, knowledge, task or goal context, and no recent conversation.

Reads nothing but the first-pass file and writes nothing but --out. Talks
only to the local Ollama. Sampling is production's (no seed), so repeated
runs can differ; run it more than once to measure that.

Usage:
  python scripts/interpret_corpus.py --first-pass FILE --out FILE
      [--model qwen3.5:9b] [--ollama http://localhost:11434]
"""

from __future__ import annotations

import argparse
import inspect
import asyncio
import hashlib
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

os.environ.setdefault("POSTGRES_PASSWORD", "unused-offline")  # load_config() at import
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx  # noqa: E402

from src import context_budget, context_builder, respond  # noqa: E402
from src.memory_client import MemorySearchResult  # noqa: E402

PERSONA_PLACEHOLDER = "You are Amy, a helpful personal assistant."


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _digest(host: str, model: str) -> str | None:
    tags = httpx.get(f"{host}/api/tags", timeout=10).json().get("models", [])
    for m in tags:
        if m.get("name") == model or m.get("model") == model:
            return m.get("digest")
    return None


def _freeze_clock(today: str) -> None:
    real = context_builder.datetime
    noon = real.fromisoformat(f"{today}T12:00:00+00:00")

    class _Frozen(real):  # type: ignore[misc, valid-type]
        @classmethod
        def now(cls, tz=None):
            return noon if tz is None or tz == timezone.utc else noon.astimezone(tz)

    context_builder.datetime = _Frozen


def _fast_prompt(entry: dict, today: str) -> str:
    memories = [
        MemorySearchResult(
            content=m["content"], role="fact" if m["kind"] == "fact" else "user", session_id="", domain=None,
            task_context_id=None, created_at="", score=1.0, keyword_overlap_count=1, query_lexeme_count=1,
            grounding=m["grounding"], engine_decided=True, kind=m["kind"],
        )
        for m in entry["firstPass"]
    ]
    fast_memories, _, _, _ = context_builder._select_pool(memories, [], [], [], context_budget.BUDGET_CHARS["fast"])
    return context_builder._build_prompt(
        persona_prompt=PERSONA_PLACEHOLDER, user_card=[], user_card_for_amy=[], skills_catalog_text="",
        memory_results=fast_memories, knowledge_results=[], open_tasks=[], relevant_goals=[], open_projects=[],
        open_teaching_session=None, knowledge_strong_relevance_score=0.02, budget="fast", planning_needed=False,
        memory_query_text=respond.memory_query_instructions(entry["vocabulary"], today, entry.get("names", [])),
    )


async def _classify(host: str, model: str, entry: dict, today: str) -> dict:
    prompt = _fast_prompt(entry, today)
    t0 = time.monotonic()
    try:
        # This turn's constrained decoding schema, exactly as build_context
        # builds it from memory-engine's options.
        schema = respond.memory_query_schema(entry["vocabulary"], entry.get("names", []))
        parsed = await respond._call_ollama(
            host, model, prompt, entry["text"], respond.AmyResponseWithMemoryQueryOutput, schema
        )
        out = respond._normalize_output(parsed, entry["text"], None, False)
        return {
            "memoryQuery": parsed.memory_query.model_dump(by_alias=True),
            "multiTurn": out.multi_turn,
            "groups": out.relevant_groups,
            "error": None,
            "promptChars": len(prompt),
            "seconds": round(time.monotonic() - t0, 2),
        }
    except Exception as e:  # production's generate_response falls back to multi_turn=True, no memoryQuery
        return {
            "memoryQuery": None, "multiTurn": True, "groups": [], "error": f"{type(e).__name__}: {e}"[:300],
            "promptChars": len(prompt), "seconds": round(time.monotonic() - t0, 2),
        }


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--first-pass", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--model", default=os.environ.get("CHAT_CLASSIFIER_MODEL") or "qwen3.5:9b")
    ap.add_argument("--ollama", default="http://localhost:11434")
    a = ap.parse_args()

    fp = json.loads(Path(a.first_pass).read_text(encoding="utf-8"))
    if fp.get("kind") != "memory-first-pass":
        raise SystemExit("--first-pass is not a memory-engine --dump-first-pass file")
    today = fp["today"]
    _freeze_clock(today)
    digest = _digest(a.ollama, a.model)
    if not digest:
        raise SystemExit(f"model {a.model} is not available at {a.ollama}")
    repo = Path(__file__).resolve().parents[2]
    git_sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=repo, capture_output=True, text=True).stdout.strip()
    dirty = subprocess.run(["git", "status", "--porcelain", "--", "agent-service/src"], cwd=repo, capture_output=True, text=True).stdout.strip()

    results: dict[str, dict] = {}
    for i, entry in enumerate(fp["queries"], 1):
        results[entry["id"]] = await _classify(a.ollama, a.model, entry, today)
        r = results[entry["id"]]
        mq = r["memoryQuery"] or {}
        print(f"[{i}/{len(fp['queries'])}] {entry['id']} {r['seconds']}s multiTurn={r['multiTurn']} "
              f"time={mq.get('time')} rel={[x.get('predicate') for x in mq.get('relations', [])]} "
              f"proposed={mq.get('includeProposed')}{' ERROR ' + r['error'] if r['error'] else ''}", flush=True)

    meta = {
        "kind": "memory-interpretations",
        "corpusVersion": fp["corpusVersion"],
        "relationStore": fp["relationStore"],
        "today": today,
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "gitSha": git_sha,
        "agentServiceUncommitted": bool(dirty),
        "classifier": {"model": a.model, "digest": digest, "ollama": a.ollama, "think": False,
                       "numPredict": respond._RESPOND_MAX_OUTPUT_TOKENS, "sampling": "production defaults (no seed)"},
        "instructions": {
            "version": respond.MEMORY_QUERY_INSTRUCTIONS_VERSION,
            "memoryQuerySha256": _sha(respond._MEMORY_QUERY_INSTRUCTIONS),
            "respondInstructionsSha256": _sha(respond.RESPOND_INSTRUCTIONS),
            "schemaSha256": _sha(json.dumps(respond.AmyResponseWithMemoryQueryOutput.model_json_schema(by_alias=True), sort_keys=True)),
            # Per-turn constrained schema: the builder's source pins it
            # (the per-query inputs are in the first-pass file).
            "constrainedDecoding": True,
            "schemaBuilderSha256": _sha(inspect.getsource(respond.memory_query_schema)),
            "datePattern": respond.MEMORY_QUERY_DATE_PATTERN,
            "maxVocabularyChars": respond.MEMORY_QUERY_MAX_VOCABULARY_CHARS,
        },
        "offlineDifferences": [
            "persona is a placeholder (live reads it from the database)",
            "no user card, knowledge, task, goal or teaching context",
            "no recent conversation",
        ],
    }
    Path(a.out).write_text(json.dumps({"meta": meta, "queries": results}, indent=2) + "\n", encoding="utf-8")
    errors = sum(1 for r in results.values() if r["error"])
    print(f"wrote {len(results)} interpretations ({errors} classifier errors) to {a.out}")


if __name__ == "__main__":
    asyncio.run(main())
