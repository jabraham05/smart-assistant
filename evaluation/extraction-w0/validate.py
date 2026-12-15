"""Validates a W0 case set against the authoring rules (authoring/README.md).

  python evaluation/extraction-w0/validate.py evaluation/extraction-w0/v1/cases.json

Checks:
- structure;
- predicates are in the registry draft;
- gold names appear verbatim in the message;
- twin links;
- the required category mix;
- an optional local denylist (EVAL_PII_DENYLIST_FILE, one term per line,
  the same convention as the memory-engine benchmark).

Prints the set's SHA-256, which is recorded before the first run. Exit 1 on
any error.
"""
import hashlib
import json
import os
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
MINIMUMS = {"twin": 16, "third_party": 4, "attribution_trap": 3, "ambiguous": 3, "no_relation": 2, "multi": 2, "symmetric": 2}
EXAMPLE_NAMES = ("Alexis Moreau", "Okafor", "Pepper", "Teo")  # README illustrations


def main(path: str) -> int:
    raw = Path(path).read_bytes()
    data = json.loads(raw)
    reg = {p["predicate"]: p for p in json.loads((HERE / "registry-draft.json").read_text(encoding="utf-8"))["predicates"]}
    errors: list[str] = []
    cases = data.get("cases") or []
    ids = [c.get("id") for c in cases]
    if len(set(ids)) != len(ids):
        errors.append("duplicate ids")
    by_id = {c.get("id"): c for c in cases}
    cats = Counter(c.get("category") for c in cases)
    if not 24 <= len(cases) <= 32:  # amendment 1: was 30; the category minimums sum to 32
        errors.append(f"{len(cases)} cases; expected 32 (the category minimums sum to 32)")
    for cat, n in MINIMUMS.items():
        if cats[cat] < n:
            errors.append(f"category {cat}: {cats[cat]} < {n}")
    unknown = set(cats) - set(MINIMUMS)
    if unknown:
        errors.append(f"unknown categories {sorted(unknown)}")
    twin_preds = set()
    for c in cases:
        cid, msg = c.get("id"), c.get("message") or ""
        if not msg.strip():
            errors.append(f"{cid}: empty message")
        if msg.rstrip().endswith("?") and c.get("category") != "ambiguous":
            errors.append(f"{cid}: message is a question")
        if any(n.lower() in msg.lower() for n in EXAMPLE_NAMES):
            errors.append(f"{cid}: reuses a README example name")
        for key in ("gold", "forbidden"):
            for t in c.get(key) or []:
                if t.get("predicate") not in reg:
                    errors.append(f"{cid}: {key} predicate {t.get('predicate')!r} not in registry draft")
                for end in ("subject", "object"):
                    v = t.get(end) or ""
                    if v != "me" and v.lower() not in msg.lower():
                        errors.append(f"{cid}: {key} {end} {v!r} not written verbatim in the message")
                if t.get("subject") == t.get("object"):
                    errors.append(f"{cid}: {key} subject == object")
        if c.get("category") == "twin":
            other = by_id.get(c.get("twinOf"))
            if not other or other.get("twinOf") != cid:
                errors.append(f"{cid}: twinOf must link both ways")
            twin_preds |= {t["predicate"] for t in c.get("gold") or [] if not reg.get(t.get("predicate"), {}).get("symmetric", True)}
        if c.get("category") == "ambiguous" and c.get("mustNotActivate") is not True:
            errors.append(f"{cid}: ambiguous cases need mustNotActivate: true")
        if c.get("category") == "attribution_trap" and not c.get("forbidden"):
            errors.append(f"{cid}: attribution_trap needs a forbidden triple")
        if c.get("category") == "no_relation" and c.get("gold"):
            errors.append(f"{cid}: no_relation must have empty gold")
        if c.get("category") == "multi" and len(c.get("gold") or []) < 2:
            errors.append(f"{cid}: multi needs 2+ gold relations")
    if len(twin_preds) < 5:
        errors.append(f"twins cover {len(twin_preds)} non-symmetric predicates; need >= 5")
    deny_file = os.environ.get("EVAL_PII_DENYLIST_FILE")
    if deny_file:
        terms = [t.strip().lower() for t in Path(deny_file).read_text(encoding="utf-8").splitlines() if t.strip()]
        text = raw.decode("utf-8").lower()
        errors += [f"denylisted term found (#{i})" for i, t in enumerate(terms) if t in text]
    for e in errors:
        print("ERROR", e)
    print(f"{len(cases)} cases {dict(cats)}; sha256 {hashlib.sha256(raw).hexdigest()}")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
