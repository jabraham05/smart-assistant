# Staging (WP-STG)

An isolated environment for the **S** checkpoint that every memory package
passes before going live (`docs/memory-programme-scope.md`, D2). It never
touches production data or credentials.

```bash
bash scripts/staging.sh selftest   # from empty: up, seed, verify, down (STG-T1..T4)
bash scripts/staging.sh id0-step1  # from empty: ID-0 step 1 evidence (S1-T1..T4), then verify, down
bash scripts/staging.sh id0-step2  # ID-0 step 2 evidence: Discord startup boundary + profile (S2-T1..T4)
bash scripts/staging.sh up         # start (generates staging-only credentials once)
bash scripts/staging.sh seed       # load the placeholder fixture corpus through the real API
bash scripts/staging.sh verify     # isolation + data checks (run it after every change to staging)
bash scripts/staging.sh down       # remove everything; proves nothing is left
python -I staging/checks_test.py   # offline unit tests for the checks (no Docker)
```

## What it is

| part | staging | production |
|---|---|---|
| Compose project | `amy-staging` (`staging/docker-compose.staging.yml`) | `assistant` |
| Network | `amy-staging_staging-net`, **`internal: true`**: no route to other networks, the host's published ports or the internet | `assistant-net` |
| Postgres | its own (`amy-staging-postgres` image, volume `amy-staging_staging-postgres-data`), production's **memory schema** only | shared |
| Ollama | its own, CPU, volume `amy-staging_staging-ollama-data`. The model is pulled once by a one-shot container on a separate egress network that holds no credentials | production's |
| memory-engine | built from this checkout as `amy-staging-memory-engine` (never a production tag) | `assistant-memory-engine` |
| Credentials | `staging/.env.staging`, generated with random values, gitignored, deleted by `down` | `.env` (never read by staging) |
| Acting users | the fixture users `eval-u1`, `eval-u2` | none (until WP-ID) |
| Data | the placeholder corpus `evaluation/memory-retrieval/v1`, PII-checked, loaded over HTTP through `/ingest` and `/memory/proposals` | real |
| Host bind mounts | **none**; files are baked into staging images | — |

## What `verify` proves

**STG-T2, static** (the rendered config):
- project name;
- networks: the runtime network is internal, with no external networks;
- every service is on the right network, with no published ports, no
  privileged mode and no `env_file`;
- no host bind mounts;
- staging-prefixed volumes and image names.

It also checks that **no production credential value** (taken from the
running production containers' `*PASSWORD|TOKEN|SECRET|KEY*` variables,
including the secret part of `name:secret` token lists) appears anywhere in
the staging config or `.env.staging`. Values are compared and never printed;
a leak is reported by variable name only. If it can't see production, it
fails closed.

**STG-T2, runtime:**
- every staging container is attached only to the internal network and
  publishes no ports;
- nothing outside staging is attached to it;
- the egress network is empty.

**STG-T2, connectivity** (`staging/isolation-check.mjs`, run inside the
staging memory-engine, which holds the staging credentials):
1. **Positive controls first.** Staging postgres, ollama and memory-engine
   must be reachable, or the negatives prove nothing.
2. **Every production container name and service name** must not resolve,
   except the shared short names, which may resolve only to staging.
3. **No TCP connection** to every production container IP on every exposed
   port, to every host-published production port (via
   `host.docker.internal`), or to the internet.

Names are resolved before connecting, and connections go to IP addresses
only. A timeout caused by DNS starvation therefore can't pass as "no route".
Observed on 2026-12-15:
- production IPs and the internet: `ENETUNREACH`;
- production names: unresolvable;
- 77/77 checks passed.

**STG-T3:** every `memory_entries` row is a fixture turn (by content hash),
with a fixture user; every relation's user is a fixture user; every
non-self entity is a fixture name.

**STG-T4:** `down` leaves no container, network, volume or staging image.

**Mutation test** (2026-12-15): attaching the staging memory-engine to the
egress network made `verify` fail at two independent layers:
- the runtime topology check;
- connectivity: it reached chat-ui, agent-service, OpenHands, n8n, Home
  Assistant and Ollama on the host, plus the internet.

So the test detects the leak it exists for.

## Limits and rules

- **Staging hosts the memory services** (postgres, ollama,
  memory-engine), plus, under the `agent` profile, agent-service, redis
  and the dev-harness (ID-0 step 1, below).
  - Adding a service (agent-service for WP-ID/WP7, chat-ui) needs that
    service's dependencies to exist in staging too.
  - In particular, agent-service must have **no** production LLM-provider,
    Honcho or other external credential. Honcho cloud holds production
    memory.
  - `verify` must pass with the new service included.
- **Seed vs benchmark.** The seed records everything "now" through the real
  write path, and gives every turn its session owner. It is a
  verification environment, not the benchmark: run status-, time- and
  relationship-aware scoring with `scripts/memory-retrieval-benchmark.sh`.
- **Never** copy production rows into staging. If a package needs a data
  shape the fixture lacks, extend the fixture (placeholders, PII-checked).

## Two findings from building it

1. **`postgres/init` can't initialize an empty database.**
   `10-add-chat-test-schema.sql` references a table that n8n creates at
   runtime, so a fresh `docker-entrypoint-initdb.d` run stops there.
   Production works only because its volume predates most scripts. Staging
   applies just the memory migrations (`staging/postgres-init.sh`, the same
   set as the benchmark). This matters for disaster recovery, and is
   recorded here, not fixed (out of WP-STG's scope).
2. **Docker Desktop can't see current files under `.claude/worktrees`
   through bind mounts.** On this machine its view of that path is a stale
   shadow (July 2026 content), so a bind mount from a worktree shows empty or
   old files without any error. Build contexts are unaffected. Hence no bind
   mounts in staging.

## ID-0 step 1: agent-service without a host port

`bash scripts/staging.sh id0-step1` is the S-checkpoint evidence for ID-0
rollout step 1 (`docs/memory-wp-id-0-auth-contract.md` §3.7.7, §5). From an
empty staging it runs up and seed, then:

| id | check |
|---|---|
| S1-T1 | staging agent-service has no host port binding |
| S1-T2 | `chat.mjs` runs end to end **through the dev-harness** (built from `scripts/dev-harness.Dockerfile`, the same file production uses): exit 0 with a non-empty reply; and, because `chat.mjs` ignores error events and exits 0 on a failed turn, `staging/stream-check.mjs` checks the raw stream: HTTP 200, at least one reply item, **zero** error events |
| S1-T3 | the isolation probe, run **from inside the dev-harness**: every production container, production service name and host-published port is unreachable; staging agent-service, redis, postgres, ollama and memory-engine are reachable |
| S1-T4 | agent-service's production-only dependencies (event-bus, knowledge-engine, graphiti-service, skills-mcp, chat-ui, n8n, Honcho cloud) do not resolve from staging |

Then the full `verify` runs with agent-service up, so its config, runtime
attachment, ports and the data check cover the new containers, and
`down` removes everything.

What staging agent-service is, and isn't:
- a **small CPU chat model** (`STAGING_CHAT_MODEL`, default `qwen3:0.6b`)
  pulled into staging's own volume. It proves the path, not answer quality.
- a **fixture-only `n8n` database** with a placeholder persona and no
  skills. Never the real persona.
- **empty growth, skills and events databases**, built from the repo's own
  migrations (an explicit list in `staging/postgres-init.sh`; a turn fails
  without them). Schema only, no data.
- **no Honcho key**, and none of the HTTP services agent-service calls
  besides memory-engine; those calls fail inside staging. agent-service
  sends memory-engine no caller token today, so its memory calls are
  refused too (WP-ID adds the token).
- **not authenticated**: ID-0's caller auth is a later rollout step.

## ID-0 step 2: Discord disabled

`bash scripts/staging.sh id0-step2` is the S-checkpoint evidence for ID-0
step 2 (contract §3.7.4, the startup and profile halves of ID-T9). It
builds the staging agent-service image and runs it with `--network none`
(nothing reachable either way), using a synthetic token that is never
printed:

| case | expected |
|---|---|
| `discord-bot` token, no `AMY_DISCORD_ENABLED` | refuses to start, with the boundary message, and the secret is not in the output |
| `discord-bot` token, `AMY_DISCORD_ENABLED=0` | refuses to start (only exactly `1` enables) |
| `discord-bot` token, `AMY_DISCORD_ENABLED=1` | starts |
| no tokens / `chat-ui` token only | starts |
| production `docker-compose.yml` | `discord-bot` is absent from the default services, present only under `--profile discord` |

The third ID-T9 half (refusing a `discord-bot` caller per request, 401)
needs caller authentication, so it lands with ID-0 step 4.
