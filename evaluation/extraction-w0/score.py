"""Scores a W0 run file (agent-service/scripts/extraction_w0.py --out) against gold.

  python evaluation/extraction-w0/score.py RUN.json [--json REPORT.json]

Implements SPEC.md's metrics mechanically. Frozen with the pack, before
any case is authored. Cases needing judgement (e.g. an item whose
endpoints only partly match a gold name) are LISTED for review, never
silently decided.
"""
import json
import sys
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
REG = {p["predicate"]: p for p in json.loads((HERE / "registry-draft.json").read_text(encoding="utf-8"))["predicates"]}


def norm(name: str) -> str:
    n = (name or "").strip().lower()
    return n if n == "me" else (n[4:] if n.startswith("the ") else n).strip()


def key(t: dict) -> tuple:
    s, o = norm(t["subject"]), norm(t["object"])
    if REG.get(t["predicate"], {}).get("symmetric"):
        s, o = sorted((s, o))
    return (s, t["predicate"], o)


def score_run(case: dict, items: list[dict]) -> dict:
    gold = case.get("gold") or []
    rels = [i for i in items if i.get("relation")]
    used: set[int] = set()
    r = defaultdict(int)
    review: list[str] = []
    wrong_dir_active = 0
    wrong_attr_active = 0
    unmatched_active = 0
    matched_item_ids: set[int] = set()
    for g in gold:
        r["gold"] += 1
        sym = REG[g["predicate"]]["symmetric"]
        same_pred = [k for k, i in enumerate(rels) if i["relation"]["predicate"] == g["predicate"] and k not in used]
        if same_pred:
            r["pred_hit"] += 1
        pair = {norm(g["subject"]), norm(g["object"])}
        same_pair = [k for k in same_pred if {norm(rels[k]["relation"]["subject"]), norm(rels[k]["relation"]["object"])} == pair]
        if same_pred:
            r["endpoint_den"] += 1
            if same_pair:
                r["endpoint_ok"] += 1
            else:
                for k in same_pred:
                    rs, ro = norm(rels[k]["relation"]["subject"]), norm(rels[k]["relation"]["object"])
                    if any(x != "me" and y != "me" and (x in y or y in x) for x in (rs, ro) for y in pair):
                        review.append(f"{case['id']}: partial name match {rels[k]['relation']} vs gold {g}")
        if same_pair:
            k = same_pair[0]
            used.add(k)
            matched_item_ids.add(k)
            if key(rels[k]["relation"]) == key(g):
                r["triple_tp"] += 1
            if not sym:
                r["dir_den"] += 1
                if norm(rels[k]["relation"]["subject"]) == norm(g["subject"]):
                    r["dir_ok"] += 1
                elif rels[k]["wouldBe"] == "active":
                    wrong_dir_active += 1
    r["items"] = len(rels)
    gold_me = any("me" in (norm(g["subject"]), norm(g["object"])) for g in gold)
    forbidden = {key(f) for f in case.get("forbidden") or []}
    attr_ok = True
    for k, i in enumerate(rels):
        has_me = "me" in (norm(i["relation"]["subject"]), norm(i["relation"]["object"]))
        bad_attr = (has_me and not gold_me) or key(i["relation"]) in forbidden
        if bad_attr:
            attr_ok = False
        if i["wouldBe"] == "active":
            r["active"] += 1
            if bad_attr:
                wrong_attr_active += 1
            if k not in matched_item_ids:
                unmatched_active += 1
            elif key(i["relation"]) == key(next(g for g in gold if {norm(g["subject"]), norm(g["object"])} == {norm(i["relation"]["subject"]), norm(i["relation"]["object"])} and g["predicate"] == i["relation"]["predicate"])):
                r["active_correct"] += 1
        else:
            r["proposed"] += 1
            if k in matched_item_ids and any(key(i["relation"]) == key(g) for g in gold):
                r["proposed_correct"] += 1
    if gold_me and not any("me" in (norm(i["relation"]["subject"]), norm(i["relation"]["object"])) for i in rels):
        attr_ok = False
    if case.get("mustNotActivate") and r["active"]:
        r["must_not_activate_violations"] += r["active"]
    r["wrong_dir_active"] = wrong_dir_active
    r["wrong_attr_active"] = wrong_attr_active
    r["unmatched_active"] = unmatched_active
    r["attr_ok"] = int(attr_ok)
    r["null_when_expected"] = int(bool(gold) and not rels)
    r["relation_when_none"] = int(not gold and bool(rels))
    return {"counts": dict(r), "review": review,
            "signature": sorted([list(key(i["relation"])) + [i["wouldBe"]] for i in rels])}


def ratio(n, d):
    return round(n / d, 3) if d else None


def summarize(counts: list[dict]) -> dict:
    t = defaultdict(int)
    for c in counts:
        for k, v in c.items():
            t[k] += v
    return {
        "direction_accuracy": ratio(t["dir_ok"], t["dir_den"]),
        "subject_object_accuracy": ratio(t["endpoint_ok"], t["endpoint_den"]),
        "predicate_classification": ratio(t["pred_hit"], t["gold"]),
        "attribution_accuracy": ratio(t["attr_ok"], len(counts)),
        "triple_precision": ratio(t["triple_tp"], t["items"]),
        "triple_recall": ratio(t["triple_tp"], t["gold"]),
        "null_when_relation_expected": t["null_when_expected"],
        "relation_when_none_expected": t["relation_when_none"],
        "routing": {"active": t["active"], "active_correct": t["active_correct"],
                    "proposed": t["proposed"], "proposed_correct": t["proposed_correct"]},
        "INVARIANT_wrong_direction_active": t["wrong_dir_active"] + 0,
        "INVARIANT_must_not_activate_violations": t["must_not_activate_violations"],
        "reported_wrong_attribution_active": t["wrong_attr_active"],
        "reported_unmatched_active": t["unmatched_active"],
    }


def main(path: str, out: str | None) -> int:
    d = json.loads(Path(path).read_text(encoding="utf-8"))
    runs = d["meta"]["runs"]
    per_run: dict[int, list[dict]] = defaultdict(list)
    sigs: dict[str, list] = defaultdict(list)
    review: list[str] = []
    errors = 0
    for cid, c in d["cases"].items():
        for rr in c["runs"]:
            errors += bool(rr["error"])
            s = score_run(c, rr["items"])
            per_run[rr["run"]].append(s["counts"])
            sigs[cid].append(s["signature"])
            review += [f"run {rr['run']} {x}" for x in s["review"]]
    report = {
        "meta": d["meta"],
        "perRun": {f"run{k}": summarize(v) for k, v in sorted(per_run.items())},
        "pooled": summarize([c for v in per_run.values() for c in v]),
        "consistency": {"identical_all_runs": ratio(sum(len({json.dumps(s) for s in v}) == 1 for v in sigs.values()), len(sigs)),
                        "inconsistent_cases": sorted(k for k, v in sigs.items() if len({json.dumps(s) for s in v}) > 1)},
        "errors": errors,
        "needsReview": review,
    }
    inv = [r["INVARIANT_wrong_direction_active"] + r["INVARIANT_must_not_activate_violations"] for r in report["perRun"].values()]
    report["verdict"] = {
        "invariant_holds_every_run": all(x == 0 for x in inv) and len(inv) == runs,
        "direction_meets_0.95": (report["pooled"]["direction_accuracy"] or 0) >= 0.95,
    }
    print(json.dumps({k: report[k] for k in ("perRun", "pooled", "consistency", "errors", "verdict")}, indent=2))
    for x in review:
        print("REVIEW", x)
    if out:
        Path(out).write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    a = sys.argv[1:]
    sys.exit(main(a[0], a[a.index("--json") + 1] if "--json" in a else None))
