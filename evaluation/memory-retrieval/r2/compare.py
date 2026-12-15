"""WP5b R2: explicit v1 (raw) vs v2 (prefixed) comparison of benchmark runs.

The checker refuses cross-version comparisons by design; this report is the
separate, explicit comparison the R2 plan calls for. Same code, same
content; only the embeddings differ.

  python evaluation/memory-retrieval/r2/compare.py   (from the repo root)
"""
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load(name):
    return json.loads((HERE / f"{name}.json").read_text(encoding="utf-8"))


def macro(run):
    g = run["summary"]["macro"]["gated"]
    return {k: g.get(k) for k in ("precision", "recall", "mrr", "abstention", "forbiddenHits", "isolationHits")}


out = {}
for mode, label in (("legacy", "layer B: legacy, the live path"), ("v2", "layer C(i): v2, unchanged DEFAULT_POLICY")):
    a, b = load(f"run-v1-{mode}"), load(f"run-v2-{mode}")
    qa = {q["id"]: q for q in a["queries"]}
    qb = {q["id"]: q for q in b["queries"]}
    lost, gained, new_forbidden, new_isolation = [], [], [], []
    for qid, x in qa.items():
        y = qb[qid]
        ra, rb = set(x["gated"]["relevantFacts"]), set(y["gated"]["relevantFacts"])
        if ra - rb:
            lost.append({"query": qid, "category": x["category"], "lost": sorted(ra - rb)})
        if rb - ra:
            gained.append({"query": qid, "category": x["category"], "gained": sorted(rb - ra)})
        fa, fb = {json.dumps(h, sort_keys=True) for h in x["gated"]["forbiddenHits"]}, {json.dumps(h, sort_keys=True) for h in y["gated"]["forbiddenHits"]}
        if fb - fa:
            new_forbidden.append({"query": qid, "hits": [json.loads(h) for h in sorted(fb - fa)]})
        if y["gated"]["isolationHits"] and not x["gated"]["isolationHits"]:
            new_isolation.append(qid)
    cats = sorted(a["summary"]["categories"])
    out[mode] = {
        "label": label,
        "macroGated": {"v1": macro(a), "v2": macro(b)},
        "categoryGatedRecall": {c: [a["summary"]["categories"][c]["gated"]["recall"], b["summary"]["categories"][c]["gated"]["recall"]] for c in cats},
        "queriesLosingRelevant": lost,
        "queriesGainingRelevant": gained,
        "newForbiddenHits": new_forbidden,
        "newIsolationHits": new_isolation,
    }

(HERE / "comparison.json").write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
for mode, r in out.items():
    print(f"== {r['label']}")
    for k in ("precision", "recall", "mrr", "abstention", "forbiddenHits", "isolationHits"):
        print(f"   {k:14s} v1 {r['macroGated']['v1'][k]}  v2 {r['macroGated']['v2'][k]}")
    print("   per-category gated recall v1 -> v2:", {c: f"{x}->{y}" for c, (x, y) in r["categoryGatedRecall"].items() if x != y})
    print("   queries losing a relevant item:", r["queriesLosingRelevant"])
    print("   queries gaining one:", [g["query"] for g in r["queriesGainingRelevant"]])
    print("   new forbidden:", r["newForbiddenHits"], " new isolation:", r["newIsolationHits"])
