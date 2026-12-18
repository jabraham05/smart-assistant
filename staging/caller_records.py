"""ID-0 step 4: match agent-service's caller_auth log records against what
staging/caller-check.mjs (and scripts/staging.sh) expect.

    python caller_records.py <agent-service.log> <expectations.jsonl> <ips.json>

expectations.jsonl: one {"name", "match", "want"|"absent", "source"?, "count"?} per line.
ips.json: {"self": <probe ip>, "chat-ui": <ip>, "dev-harness": [<ip>...]}.

PASS/FAIL per expectation, then: every record agent-service wrote must be
accounted for by some expectation (an unaccounted record is an unexpected or
unidentified caller, and fails). Prints records' fields, never credentials
(the records contain none; staging.sh greps the raw log for that separately).
"""

from __future__ import annotations

import json
import sys


def load_records(path: str) -> list[dict]:
    out = []
    for line in open(path, encoding="utf-8", errors="replace"):
        i = line.find("caller_auth {")
        if i >= 0:
            out.append(json.loads(line[i + len("caller_auth "):]))
    return out


def matches(rec: dict, match: dict) -> bool:
    return all(rec.get(k) == v for k, v in match.items())


def field_ok(rec: dict, key: str, want) -> bool:
    got = rec.get(key)
    if key == "claim" and want == "other":
        return isinstance(got, str) and got.startswith("other#")
    return got == want


def main(argv: list[str]) -> int:
    records = load_records(argv[1])
    exps = [json.loads(l) for l in open(argv[2], encoding="utf-8") if l.strip()]
    ips = json.load(open(argv[3], encoding="utf-8"))
    used: set[int] = set()
    rc = 0
    for e in exps:
        hits = [i for i, r in enumerate(records) if matches(r, e["match"])]
        if e.get("absent"):
            if hits:
                print(f"FAIL  {e['name']}: expected no record, found {len(hits)}"); rc = 1
            else:
                print(f"PASS  {e['name']}: public path, no record (as designed)")
            continue
        if not hits:
            print(f"FAIL  {e['name']}: no record matching {e['match']}"); rc = 1; continue
        want_count = e.get("count", 1 if "ua" in e["match"] else None)
        if want_count is not None and len(hits) != want_count:
            print(f"FAIL  {e['name']}: {len(hits)} records, expected {want_count}"); rc = 1
        bad = []
        for i in hits:
            r = records[i]
            used.add(i)
            for k, v in e["want"].items():
                if not field_ok(r, k, v):
                    bad.append(f"{k}={r.get(k)!r} (want {v!r})")
            src = e.get("source")
            if src:
                want_ip = ips.get(src)
                ok_ips = want_ip if isinstance(want_ip, list) else [want_ip]
                if r.get("source") not in ok_ips:
                    bad.append(f"source={r.get('source')} (want {src} {want_ip})")
        r0 = records[hits[0]]
        summary = f"caller={r0.get('caller')} violations={r0.get('violations')} claim={r0.get('claim')} principal={r0.get('principal')} action={r0.get('action')!r}"
        if bad:
            print(f"FAIL  {e['name']}: {'; '.join(sorted(set(bad)))}"); rc = 1
        else:
            print(f"PASS  {e['name']}: {len(hits)} record(s), {summary}" + (f", source={r0.get('source')}" if e.get("source") else ""))
    extra = [records[i] for i in range(len(records)) if i not in used]
    if extra:
        rc = 1
        for r in extra:
            print(f"FAIL  unaccounted record (unexpected or unidentified caller): {json.dumps(r)}")
    else:
        print(f"PASS  all {len(records)} caller_auth records are accounted for: no unexpected or unidentified caller")
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv))
