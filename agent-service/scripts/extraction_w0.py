"""W0: offline extraction-correctness measurement (evaluation/extraction-w0/SPEC.md).

Runs each authored message through the REAL classifier path:
- the production fast prompt (context_builder._build_prompt, empty memory
  context, placeholder persona) with the FROZEN addition from
  evaluation/extraction-w0/candidate-form.md inserted after the
  memorableItems paragraph;
- respond._call_ollama with the schema extended by `relation`.

It applies production's memorable-item filter (valid type, non-empty
content), then computes each item's would-be status with the frozen
deterministic activation rule.

Offline only: writes nothing but --out. No production code is changed;
the addition and schema exist only in this process.

Usage:
  python scripts/extraction_w0.py --cases ../evaluation/extraction-w0/v1/cases.json --runs 3 --out FILE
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
from typing import Literal, Optional

os.environ.setdefault("POSTGRES_PASSWORD", "unused-offline")  # load_config() at import
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx  # noqa: E402
from pydantic import BaseModel, Field  # noqa: E402

from src import context_builder, respond  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
W0 = REPO / "evaluation" / "extraction-w0"
PERSONA_PLACEHOLDER = "You are Amy, a helpful personal assistant."
ANCHOR = "content is a short, self-contained sentence - don't assume prior context."


def _sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def frozen_addition(registry: list[dict]) -> str:
    form = (W0 / "candidate-form.md").read_text(encoding="utf-8")
    text = form.split("```text\n", 1)[1].split("\n```", 1)[0]
    lines = "\n".join(f"- {p['predicate']}: {p['meaning']}" + (" (symmetric)" if p["symmetric"] else "") for p in registry)
    return " " + text.replace("{PREDICATE_LIST}", lines).replace("\n", " ").replace("  ", " ")


def build_models(predicates: list[str]):
    Pred = Literal[tuple(predicates)]  # type: ignore[valid-type]

    class RelationW0(BaseModel):
        subject: str
        predicate: Pred  # type: ignore[valid-type]
        object: str
        direction_clear: bool = Field(alias="directionClear")
        model_config = {"populate_by_name": True, "extra": "forbid"}

    class MemorableItemW0(BaseModel):
        type: str
        content: str
        relation: Optional[RelationW0]
        model_config = {"extra": "forbid"}

    class AmyResponseW0(respond.AmyResponseOutput):
        memorable_items: list[MemorableItemW0] = Field(alias="memorableItems")

    return AmyResponseW0


def would_be_status(rel: dict, message: str, predicates: set[str]) -> str:
    """The frozen activation rule (candidate-form.md). The model never decides alone."""
    ends = (rel["subject"], rel["object"])
    ok = (
        rel["predicate"] in predicates
        and rel["directionClear"] is True
        and all(e == "me" or (e.strip() and e.lower() in message.lower()) for e in ends)
        and rel["subject"].strip().lower() != rel["object"].strip().lower()
    )
    return "active" if ok else "proposed"


def _digest(host: str, model: str) -> str | None:
    for m in httpx.get(f"{host}/api/tags", timeout=10).json().get("models", []):
        if m.get("name") == model or m.get("model") == model:
            return m.get("digest")
    return None


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cases", required=True)
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--out", required=True)
    ap.add_argument("--model", default=os.environ.get("CHAT_CLASSIFIER_MODEL") or "qwen3.5:9b")
    ap.add_argument("--ollama", default="http://localhost:11434")
    a = ap.parse_args()

    cases_raw = Path(a.cases).read_bytes()
    cases = json.loads(cases_raw)
    registry_raw = (W0 / "registry-draft.json").read_bytes()
    registry = json.loads(registry_raw)["predicates"]
    preds = [p["predicate"] for p in registry]

    addition = frozen_addition(registry)
    base = context_builder.RESPOND_INSTRUCTIONS
    if base.count(ANCHOR) != 1:
        raise SystemExit("memorableItems anchor not found exactly once; production prompt changed - re-freeze W0")
    context_builder.RESPOND_INSTRUCTIONS = base.replace(ANCHOR, ANCHOR + addition)
    respond.AmyResponseOutput = build_models(preds)  # _call_ollama reads the module global

    digest = _digest(a.ollama, a.model)
    if not digest:
        raise SystemExit(f"model {a.model} is not available at {a.ollama}")
    prompt = context_builder._build_prompt(
        persona_prompt=PERSONA_PLACEHOLDER, user_card=[], user_card_for_amy=[], skills_catalog_text="",
        memory_results=[], knowledge_results=[], open_tasks=[], relevant_goals=[], open_projects=[],
        open_teaching_session=None, knowledge_strong_relevance_score=0.02, budget="fast", planning_needed=False,
    )
    if addition.strip()[:60] not in prompt:
        raise SystemExit("frozen addition did not reach the prompt")

    pset = set(preds)
    out: dict[str, dict] = {c["id"]: {**c, "runs": []} for c in cases["cases"]}
    for run in range(1, a.runs + 1):
        for i, c in enumerate(cases["cases"], 1):
            t0 = time.monotonic()
            rec: dict = {"run": run, "items": [], "error": None}
            try:
                parsed = await respond._call_ollama(a.ollama, a.model, prompt, c["message"])
                for it in parsed.memorable_items:
                    if it.type not in respond.MEMORABLE_ITEM_TYPES or not (it.content and it.content.strip()):
                        continue  # production's filter
                    rel = it.relation.model_dump(by_alias=True) if it.relation else None
                    rec["items"].append({"type": it.type, "content": it.content.strip(), "relation": rel,
                                         "wouldBe": would_be_status(rel, c["message"], pset) if rel else None})
                rec["multiTurn"] = parsed.multi_turn
            except Exception as e:
                rec["error"] = f"{type(e).__name__}: {e}"[:300]
            rec["seconds"] = round(time.monotonic() - t0, 2)
            out[c["id"]]["runs"].append(rec)
            print(f"[run {run} {i}/{len(cases['cases'])}] {c['id']} {rec['seconds']}s items={len(rec['items'])}"
                  f"{' ERROR ' + rec['error'] if rec['error'] else ''}", flush=True)

    git_sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=REPO, capture_output=True, text=True).stdout.strip()
    Path(a.out).write_text(json.dumps({
        "meta": {
            "kind": "extraction-w0", "dataset": cases.get("dataset"), "runs": a.runs, "gitSha": git_sha,
            "startedAt": datetime.now(timezone.utc).isoformat(),
            "classifier": {"model": a.model, "digest": digest, "sampling": "production defaults (no seed)"},
            "sha256": {"cases": _sha(cases_raw), "registryDraft": _sha(registry_raw),
                       "candidateForm": _sha((W0 / "candidate-form.md").read_bytes()),
                       "prompt": _sha(prompt.encode("utf-8")), "productionInstructions": _sha(base.encode("utf-8"))},
            "offlineDifferences": ["placeholder persona", "empty memory, knowledge, task and goal context",
                                   "no recent conversation", "nothing written anywhere"],
        },
        "cases": out,
    }, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {len(out)} cases x {a.runs} runs to {a.out}")


if __name__ == "__main__":
    asyncio.run(main())
