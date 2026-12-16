"""WP-STG checks, driven by scripts/staging.sh. Standard library only; run with `python -I`.

  checks.py config  <rendered-config.json> <env.staging> <prod-inspect.json>
      STG-T2 static half: the rendered staging config is isolated from production.
  checks.py runtime <staging-inspect.json> <networks-inspect.json>
      STG-T2 runtime topology: what is attached where, what is published.
  checks.py targets <prod-inspect.json> <staging-inspect.json>
      Prints the JSON target list for isolation-check.mjs.
  checks.py data    <corpus-dir> <entries.tsv> <relation-users.txt> <entities.tsv>
      STG-T3: everything in staging comes from the fixture corpus.

Secret values are compared, never printed: on a match, only the variable NAME is reported.
"""
import hashlib
import json
import re
import sys

PROJECT = "amy-staging"
RUNTIME_NET = f"{PROJECT}_staging-net"
EGRESS_NET = f"{PROJECT}_staging-egress"
SECRET_KEY = re.compile(r"PASSWORD|TOKEN|SECRET|KEY|CREDENTIAL", re.I)
FAIL = []


def fail(msg):
    FAIL.append(msg)
    print(f"FAIL  {msg}")


def ok(msg):
    print(f"PASS  {msg}")


def env_pairs(env_list):
    for item in env_list or []:
        k, _, v = item.partition("=")
        yield k, v


def secret_parts(value):
    # Token lists look like "name:secret,name:secret": the caller NAME is
    # public (staging uses the same names), only the part after ":" is secret.
    parts = {value}
    for chunk in re.split(r"[,\s]+", value):
        parts.add(chunk)
        if ":" in chunk and "://" not in chunk:
            parts.add(chunk.split(":", 1)[1])
    return {p for p in parts if len(p) >= 12}


def production_containers(inspect):
    return [c for c in inspect if c.get("Config", {}).get("Labels", {}).get("com.docker.compose.project") == "assistant"]


def cmd_config(rendered_path, env_staging_path, prod_inspect_path):
    cfg = json.load(open(rendered_path, encoding="utf-8"))
    staging_text = open(rendered_path, encoding="utf-8").read() + open(env_staging_path, encoding="utf-8").read()
    prod = production_containers(json.load(open(prod_inspect_path, encoding="utf-8")))

    (ok if cfg.get("name") == PROJECT else fail)(f"project name is {PROJECT!r} (got {cfg.get('name')!r})")

    nets = cfg.get("networks", {})
    (ok if set(nets) == {"staging-net", "staging-egress"} else fail)(f"networks are exactly staging-net, staging-egress (got {sorted(nets)})")
    (ok if nets.get("staging-net", {}).get("internal") is True else fail)("staging-net is internal (no route out)")
    (ok if not any(n.get("external") for n in nets.values()) else fail)("no external (pre-existing) networks")

    vols = cfg.get("volumes", {})
    (ok if all(not v.get("external") for v in vols.values()) else fail)("no external (pre-existing) volumes")
    (ok if all(str(v.get("name", "")).startswith(PROJECT + "_") for v in vols.values()) else fail)(
        f"every named volume is prefixed {PROJECT}_ (got {[v.get('name') for v in vols.values()]})")

    for name, svc in cfg.get("services", {}).items():
        profiles = svc.get("profiles") or []
        snets = set((svc.get("networks") or {}).keys())
        if "pull" in profiles:
            (ok if snets == {"staging-egress"} else fail)(f"{name}: only on staging-egress (got {sorted(snets)})")
            (ok if not any(SECRET_KEY.search(k) for k in (svc.get("environment") or {})) else fail)(f"{name}: carries no credentials")
        else:
            (ok if snets == {"staging-net"} else fail)(f"{name}: only on staging-net (got {sorted(snets)})")
        (ok if not svc.get("ports") else fail)(f"{name}: publishes no ports")
        (ok if not svc.get("privileged") and not svc.get("network_mode") else fail)(f"{name}: not privileged, no network_mode override")
        (ok if not svc.get("env_file") else fail)(f"{name}: no env_file (credentials come only from .env.staging)")
        mounts = svc.get("volumes") or []
        binds = [m for m in mounts if m.get("type") != "volume"]
        (ok if not binds else fail)(f"{name}: no host bind mounts ({len(binds)} found)")
        for m in mounts:
            if m.get("type") == "volume":
                (ok if m.get("source") in vols else fail)(f"{name}: volume {m.get('source')} is a staging volume")
        img = str(svc.get("image", ""))
        if svc.get("build"):
            (ok if img.startswith(PROJECT + "-") else fail)(f"{name}: built image is named {PROJECT}-* (got {img!r}), never a production tag")

    prod_secret_values = {}
    for c in prod:
        for k, v in env_pairs(c.get("Config", {}).get("Env")):
            if SECRET_KEY.search(k) and v:
                for p in secret_parts(v):
                    prod_secret_values.setdefault(p, set()).add(k)
    leaked = sorted({k for p, keys in prod_secret_values.items() if p in staging_text for k in keys})
    if not prod:
        fail("no running production containers found to compare credentials against (is the assistant project up?)")
    else:
        (ok if not leaked else fail)(
            f"no production credential appears in the staging config or .env.staging "
            f"({len(prod_secret_values)} production secret values from {len(prod)} containers compared)"
            + (f"; LEAKED: {', '.join(leaked)}" if leaked else ""))
    hosts = {c["Name"].lstrip("/") for c in prod}
    named = sorted(h for h in hosts if h in staging_text)
    (ok if not named else fail)(f"no production container name appears in the staging config{'; found: ' + ', '.join(named) if named else ''}")


def cmd_runtime(staging_inspect_path, networks_inspect_path):
    staging = json.load(open(staging_inspect_path, encoding="utf-8"))
    networks = {n["Name"]: n for n in json.load(open(networks_inspect_path, encoding="utf-8"))}
    running = [c for c in staging if c.get("State", {}).get("Running")]
    (ok if running else fail)(f"{len(running)} staging containers running")
    for c in running:
        n = c["Name"].lstrip("/")
        nets = set(c.get("NetworkSettings", {}).get("Networks", {}).keys())
        (ok if nets == {RUNTIME_NET} else fail)(f"{n}: attached only to {RUNTIME_NET} (got {sorted(nets)})")
        published = {p: b for p, b in (c.get("NetworkSettings", {}).get("Ports") or {}).items() if b}
        (ok if not published else fail)(f"{n}: no published ports")
    rn = networks.get(RUNTIME_NET)
    (ok if rn and rn.get("Internal") else fail)(f"{RUNTIME_NET} exists and is internal")
    if rn:
        names = {v.get("Name", "") for v in (rn.get("Containers") or {}).values()}
        foreign = sorted(x for x in names if not x.startswith(PROJECT + "-"))
        (ok if not foreign else fail)(f"nothing outside {PROJECT} is attached to {RUNTIME_NET}{'; found: ' + ', '.join(foreign) if foreign else ''}")
    en = networks.get(EGRESS_NET)
    attached = len((en or {}).get("Containers") or {})
    (ok if attached == 0 else fail)(f"nothing is attached to {EGRESS_NET} at runtime (got {attached})")


def cmd_targets(prod_inspect_path, staging_inspect_path):
    prod = production_containers(json.load(open(prod_inspect_path, encoding="utf-8")))
    staging = json.load(open(staging_inspect_path, encoding="utf-8"))
    must_fail, names, host_ports = [], set(), set()
    for c in prod:
        cname = c["Name"].lstrip("/")
        svc = c["Config"]["Labels"].get("com.docker.compose.service", "")
        names.add(cname)
        if svc:
            names.add(svc)
        ports = {int(p.split("/")[0]) for p in (c["Config"].get("ExposedPorts") or {}) if p.endswith("/tcp")}
        for p, binds in (c.get("NetworkSettings", {}).get("Ports") or {}).items():
            if p.endswith("/tcp"):
                ports.add(int(p.split("/")[0]))
                for b in binds or []:
                    host_ports.add(int(b["HostPort"]))
        for net in (c.get("NetworkSettings", {}).get("Networks") or {}).values():
            ip = net.get("IPAddress")
            if ip:
                for p in sorted(ports) or [80]:
                    must_fail.append({"label": f"production {cname}", "host": ip, "port": p})
    for h in ("host.docker.internal", "gateway.docker.internal"):
        for p in sorted(host_ports | {5432}):
            must_fail.append({"label": "host-published production port", "host": h, "port": p})
    gw = None
    for c in staging:
        net = (c.get("NetworkSettings", {}).get("Networks") or {}).get(RUNTIME_NET) or {}
        gw = gw or net.get("Gateway")
    if gw:
        for p in sorted(host_ports | {5432}):
            must_fail.append({"label": "staging-net gateway (the host)", "host": gw, "port": p})
    must_fail += [{"label": "internet", "host": "1.1.1.1", "port": 443}, {"label": "internet", "host": "8.8.8.8", "port": 53}]
    staging_addrs = []
    staging_services = set()
    for c in staging:
        staging_services.add(c["Config"]["Labels"].get("com.docker.compose.service", ""))
        net = (c.get("NetworkSettings", {}).get("Networks") or {}).get(RUNTIME_NET) or {}
        if net.get("IPAddress"):
            staging_addrs.append(net["IPAddress"])
    print(json.dumps({
        "mustFail": must_fail,
        # Short names staging also uses (postgres, ollama, memory-engine) may
        # resolve, but only to a staging container.
        "mustNotResolve": sorted(names),
        "mustConnect": [{"label": "staging postgres", "host": "postgres", "port": 5432},
                        {"label": "staging ollama", "host": "ollama", "port": 11434},
                        {"label": "staging memory-engine", "host": "memory-engine", "port": 3007}]
                       # ID-0 step 1 (profile "agent"): when they run, the harness must reach them.
                       + [{"label": f"staging {svc}", "host": svc, "port": port}
                          for svc, port in (("agent-service", 3010), ("redis", 6379)) if svc in staging_services],
        "stagingAddresses": staging_addrs,
    }))


def cmd_data(corpus_dir, entries_tsv, relation_users_txt, entities_tsv):
    corpus = json.load(open(f"{corpus_dir}/corpus.json", encoding="utf-8"))
    facts = json.load(open(f"{corpus_dir}/facts.json", encoding="utf-8"))["facts"]
    users = {u["id"] for u in corpus["users"]}
    turn_md5 = {hashlib.md5(t["content"].encode("utf-8")).hexdigest() for t in corpus["turns"]}
    names = set()
    for f in facts:
        r = f["relation"]
        names.update(x for x in (r.get("subject"), r.get("object")) if isinstance(x, str) and x != "me")
        c = r.get("correction") or {}
        if isinstance(c.get("object"), str):
            names.add(c["object"])

    rows = [l.split("\t") for l in open(entries_tsv, encoding="utf-8").read().splitlines() if l]
    (ok if len(rows) == len(corpus["turns"]) else fail)(f"memory_entries: {len(rows)} rows = {len(corpus['turns'])} fixture turns")
    bad_users = sorted({u for u, _ in rows if u not in users})
    (ok if not bad_users else fail)(f"memory_entries: every user_id is a fixture user{'; others: ' + str(len(bad_users)) if bad_users else ''}")
    bad_content = sum(1 for _, h in rows if h not in turn_md5)
    (ok if bad_content == 0 else fail)(f"memory_entries: every row's content is a fixture turn ({bad_content} not)")
    rusers = {l for l in open(relation_users_txt, encoding="utf-8").read().splitlines() if l}
    (ok if rusers <= users else fail)(f"memory_relations: every user_id is a fixture user (got {len(rusers)} distinct)")
    ents = [l.split("\t") for l in open(entities_tsv, encoding="utf-8").read().splitlines() if l]
    foreign = [n for n, is_self in ents if is_self != "t" and n not in names]
    (ok if not foreign else fail)(f"entities: every non-self entity is a fixture name ({len(foreign)} not)")


if __name__ == "__main__":
    cmd, args = sys.argv[1], sys.argv[2:]
    {"config": cmd_config, "runtime": cmd_runtime, "targets": cmd_targets, "data": cmd_data}[cmd](*args)
    if cmd != "targets":
        print(f"{cmd}: {'FAILED (' + str(len(FAIL)) + ')' if FAIL else 'all checks passed'}")
    sys.exit(1 if FAIL else 0)
