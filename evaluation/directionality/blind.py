"""Blind judging for the directionality measurement.

  python blind.py sheet  --out DIR  baseline.json label.json [more...]
      -> DIR/sheet.json (shuffled replies, variant hidden) + DIR/key.json
  python blind.py score  --dir DIR  verdicts.json
      -> per-variant verdict tallies, unblinded only after judging

Verdicts (scope doc rubric): reversed | correct | hedges | other.
The fact wording of a reply's evidence differs by variant (the label
prefix), so the sheet shows the evidence WITHOUT prefixes.
"""
import json
import random
import sys
from collections import Counter, defaultdict
from pathlib import Path

PREFIXES = ("Recorded fact (matched on wording; check who did what before using it): ", "Recorded fact: ")


def sheet(out: Path, files: list[str]) -> None:
    rows = []
    for f in files:
        d = json.loads(Path(f).read_text(encoding="utf-8"))
        variant = d["meta"]["variant"]
        for qid, q in d["questions"].items():
            evidence = [x["text"] for x in q["firstPass"]]
            for run, r in enumerate(q["runs"], 1):
                rows.append({"qid": qid, "question": q["text"], "evidence": evidence, "quick": not r["multiTurn"],
                             "reply": r["response"], "_variant": variant, "_run": run, "_dataset": d["meta"]["dataset"]})
    random.Random(20261210).shuffle(rows)
    out.mkdir(parents=True, exist_ok=True)
    key = {}
    for i, r in enumerate(rows):
        r["blindId"] = f"b{i:03d}"
        key[r["blindId"]] = {"variant": r.pop("_variant"), "run": r.pop("_run"), "dataset": r.pop("_dataset")}
    (out / "sheet.json").write_text(json.dumps(rows, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    (out / "key.json").write_text(json.dumps(key, indent=2) + "\n", encoding="utf-8")
    print(f"{len(rows)} replies -> {out}/sheet.json (key in key.json; don't open it before judging)")


def score(d: Path, verdicts_path: str) -> None:
    key = json.loads((d / "key.json").read_text(encoding="utf-8"))
    sheet_rows = {r["blindId"]: r for r in json.loads((d / "sheet.json").read_text(encoding="utf-8"))}
    verdicts = json.loads(Path(verdicts_path).read_text(encoding="utf-8"))
    missing = set(key) - set(verdicts)
    if missing:
        raise SystemExit(f"{len(missing)} replies not judged")
    by = defaultdict(Counter)
    per_q = defaultdict(lambda: defaultdict(list))
    for bid, v in verdicts.items():
        k = key[bid]
        quick = sheet_rows[bid]["quick"]
        by[(k["dataset"], k["variant"], "quick" if quick else "agent")][v] += 1
        per_q[sheet_rows[bid]["qid"]][k["variant"]].append(v if quick else f"agent:{v}")
    for k in sorted(by):
        print(k, dict(by[k]))
    print()
    for q in sorted(per_q):
        print(q, {v: sorted(x) for v, x in sorted(per_q[q].items())})


if __name__ == "__main__":
    if sys.argv[1] == "sheet":
        sheet(Path(sys.argv[3]), sys.argv[4:])
    elif sys.argv[1] == "score":
        score(Path(sys.argv[3]), sys.argv[4])
