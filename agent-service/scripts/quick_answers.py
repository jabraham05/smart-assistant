"""Answer-level directionality measurement (docs/memory-retrieval-directionality.md).

For each question in a memory-engine first-pass dump (harness --mode v2
--dump-first-pass, optionally --questions), runs the REAL quick path: the
fast-tier pool selected with context_builder._select_pool, the production
fast prompt from context_builder._build_prompt (clock frozen at the corpus
"today"; interpretation feature OFF), the classifier through
respond._call_ollama + respond._normalize_output. Records the reply text
and whether the turn stayed on the quick path (multiTurn false) - only
then is the reply the user's answer.

--variant:
  baseline   v2 facts rendered as today: "Recorded fact: <fact>"
  label      Option 1: "Recorded fact (matched on wording; check who did
             what before using it): <fact>" - wording fixed in the scope
             doc before any result was seen.

Offline differences from live (recorded in the output): placeholder
persona; no user card, knowledge, task, goal or teaching context; no
recent conversation. Sampling is production's (no seed): use --runs.

Usage:
  python scripts/quick_answers.py --first-pass FILE --variant baseline --runs 3 --out FILE
"""

from __future__ import annotations

import argparse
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
FACT_PREFIX = {
    "baseline": "Recorded fact: ",
    "label": "Recorded fact (matched on wording; check who did what before using it): ",
}


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _digest(host: str, model: str) -> str | None:
    for m in httpx.get(f"{host}/api/tags", timeout=10).json().get("models", []):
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


def _memories(entry: dict, variant: str) -> list[MemorySearchResult]:
    out = []
    for i, m in enumerate(entry["firstPass"]):
        is_fact = m["kind"] == "fact"
        out.append(MemorySearchResult(
            content=(FACT_PREFIX[variant] + m["text"]) if is_fact else m["text"],
            role="fact" if is_fact else m.get("role", "user"), session_id="", domain=None, task_context_id=None,
            created_at="", score=1.0 - i * 0.01,  # the engine's rank order
            keyword_overlap_count=1, query_lexeme_count=1, grounding=m["grounding"],
            engine_decided=True, kind="fact" if is_fact else "turn",
        ))
    return out


def _fast_prompt(entry: dict, variant: str) -> tuple[str, list[str]]:
    mem = _memories(entry, variant)
    fast, _, _, _ = context_builder._select_pool(mem, [], [], [], context_budget.BUDGET_CHARS["fast"])
    shown = [entry["firstPass"][mem.index(m)]["id"] for m in fast]
    prompt = context_builder._build_prompt(
        persona_prompt=PERSONA_PLACEHOLDER, user_card=[], user_card_for_amy=[], skills_catalog_text="",
        memory_results=fast, knowledge_results=[], open_tasks=[], relevant_goals=[], open_projects=[],
        open_teaching_session=None, knowledge_strong_relevance_score=0.02, budget="fast", planning_needed=False,
    )
    return prompt, shown


async def _answer(host: str, model: str, entry: dict, variant: str) -> dict:
    prompt, shown = _fast_prompt(entry, variant)
    t0 = time.monotonic()
    try:
        parsed = await respond._call_ollama(host, model, prompt, entry["text"])
        out = respond._normalize_output(parsed, entry["text"], None, False)
        return {"response": out.response, "multiTurn": out.multi_turn, "shown": shown, "error": None,
                "promptChars": len(prompt), "seconds": round(time.monotonic() - t0, 2)}
    except Exception as e:  # production falls back to multi_turn=True (agent path)
        return {"response": None, "multiTurn": True, "shown": shown, "error": f"{type(e).__name__}: {e}"[:300],
                "promptChars": len(prompt), "seconds": round(time.monotonic() - t0, 2)}


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--first-pass", required=True)
    ap.add_argument("--variant", choices=sorted(FACT_PREFIX), required=True)
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--only", help="comma-separated question ids")
    ap.add_argument("--out", required=True)
    ap.add_argument("--model", default=os.environ.get("CHAT_CLASSIFIER_MODEL") or "qwen3.5:9b")
    ap.add_argument("--ollama", default="http://localhost:11434")
    a = ap.parse_args()

    fp = json.loads(Path(a.first_pass).read_text(encoding="utf-8"))
    if fp.get("kind") != "memory-first-pass":
        raise SystemExit("--first-pass is not a memory-engine --dump-first-pass file")
    _freeze_clock(fp["today"])
    digest = _digest(a.ollama, a.model)
    if not digest:
        raise SystemExit(f"model {a.model} is not available at {a.ollama}")
    only = set(a.only.split(",")) if a.only else None
    entries = [e for e in fp["queries"] if not only or e["id"] in only]
    repo = Path(__file__).resolve().parents[2]
    git_sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=repo, capture_output=True, text=True).stdout.strip()

    results: dict[str, list[dict]] = {}
    for run in range(1, a.runs + 1):
        for i, e in enumerate(entries, 1):
            r = await _answer(a.ollama, a.model, e, a.variant)
            results.setdefault(e["id"], []).append(r)
            print(f"[run {run} {i}/{len(entries)}] {e['id']} {r['seconds']}s quick={not r['multiTurn']}"
                  f"{' ERROR ' + r['error'] if r['error'] else ''}", flush=True)

    Path(a.out).write_text(json.dumps({
        "meta": {
            "kind": "quick-answers", "dataset": fp.get("dataset"), "variant": a.variant, "factPrefix": FACT_PREFIX[a.variant],
            "runs": a.runs, "today": fp["today"], "gitSha": git_sha, "startedAt": datetime.now(timezone.utc).isoformat(),
            "classifier": {"model": a.model, "digest": digest, "sampling": "production defaults (no seed)"},
            "respondInstructionsSha256": _sha(respond.RESPOND_INSTRUCTIONS),
            "offlineDifferences": ["placeholder persona", "no user card, knowledge, task, goal or teaching context",
                                   "no recent conversation"],
        },
        "questions": {e["id"]: {"text": e["text"], "user": e["user"], "category": e.get("category"),
                                "polarity": e.get("polarity"), "firstPass": e["firstPass"], "runs": results[e["id"]]}
                      for e in entries},
    }, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {len(entries)} questions x {a.runs} runs ({a.variant}) to {a.out}")


if __name__ == "__main__":
    asyncio.run(main())
