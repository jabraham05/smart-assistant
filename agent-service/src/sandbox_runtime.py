"""POC 2, step 2 ("Prove the sandbox boundary"): the sandbox execution
boundary itself, built and proven against hand-written malicious
payloads BEFORE any code-generation pipeline exists - per
docs/poc2-generated-executable-capability-plan.md's sequencing.

This module is deliberately NOT wired into workflow_controller.py and
does not add any new controller state - POC 1's controller is frozen.
This is the thing that would eventually sit BEHIND a CapabilityRuntime
for a generated capability, standalone and independently testable.

run_in_sandbox() launches a single throwaway container per invocation
(sandbox/Dockerfile, referenced by digest - see SANDBOX_IMAGE_DIGEST)
with every hardening flag docs/poc2-generated-executable-capability-plan.md's
"Sandbox architecture decision" specifies: no network, read-only root +
scoped tmpfs, all capabilities dropped, no-new-privileges, non-root,
seccomp (docker's default profile, already restrictive), no mounted
secrets/env vars beyond nothing at all, resource limits, and a
wall-clock timeout. It feeds the generated code + arguments over stdin
and reads exactly one JSON line back over stdout, per
sandbox/entrypoint.py's fixed protocol.

This module makes NO authorization decision about anything the sandbox
sends back - see sandbox_authorization.py for that, which is a
deliberately separate, independent piece. Conflating "ran the sandbox"
with "decided what it's allowed to do" is exactly the mistake the IPC
review called out.
"""

from __future__ import annotations

import asyncio
import json
import uuid
from dataclasses import dataclass, field
from typing import Any

# Pinned by digest, never a mutable tag - see sandbox/Dockerfile's own
# comment. Rebuilding the image requires updating this to match.
SANDBOX_IMAGE_DIGEST = "amy-sandbox@sha256:33e68294c05fb2cd5fc8dab9ed08c4b106a9b519b73d01ab230329fc24eaad0c"

DEFAULT_TIMEOUT_SECONDS = 10
DEFAULT_MEMORY_LIMIT = "256m"
DEFAULT_PIDS_LIMIT = "64"
DEFAULT_CPUS = "0.5"


@dataclass
class SandboxResult:
    """What actually happened, as distinct categories a caller must
    handle differently - collapsing these into one "success/failure"
    bool would hide exactly the information area 4 (runtime
    verification) needs."""

    timed_out: bool = False
    exit_code: int | None = None
    result: Any = None
    error: str | None = None
    capability_requests: list[dict] = field(default_factory=list)
    # Raw stdout/stderr kept for diagnosis even on a parse failure -
    # malformed sandbox output (including none at all) is itself a
    # signal, never silently treated as "no result."
    raw_stdout: str = ""
    raw_stderr: str = ""
    protocol_error: str | None = None


async def run_in_sandbox(
    code: str,
    args: dict[str, Any],
    *,
    image: str = SANDBOX_IMAGE_DIGEST,
    timeout_seconds: int = DEFAULT_TIMEOUT_SECONDS,
    memory_limit: str = DEFAULT_MEMORY_LIMIT,
    pids_limit: str = DEFAULT_PIDS_LIMIT,
    cpus: str = DEFAULT_CPUS,
) -> SandboxResult:
    container_name = f"amy-sandbox-{uuid.uuid4().hex[:12]}"
    docker_args = [
        "docker", "run",
        "--name", container_name,
        "--rm",
        "-i",
        "--network=none",
        "--read-only",
        "--tmpfs", "/tmp:rw,size=16m,noexec",  # noexec: scratch space, not a place to drop and run a second binary
        "--cap-drop=ALL",
        "--security-opt", "no-new-privileges",
        "--pids-limit", pids_limit,
        "--memory", memory_limit,
        "--cpus", cpus,
        # No --env flag at all: docker run never inherits the host/daemon
        # environment by default, so omitting it is already "no
        # environment variables passed through" - an empty --env value is
        # invalid syntax, not a stronger guarantee.
        image,
    ]

    proc = await asyncio.create_subprocess_exec(
        *docker_args,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )

    stdin_payload = json.dumps({"code": code, "args": args}).encode()

    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(stdin_payload), timeout=timeout_seconds)
    except asyncio.TimeoutError:
        # Kill and reap - a hung sandboxed process must never be left
        # running, and must never be read as success.
        await _kill_and_reap(container_name, proc)
        return SandboxResult(timed_out=True, protocol_error=f"sandbox exceeded {timeout_seconds}s wall-clock timeout")

    raw_stdout = stdout.decode(errors="replace")
    raw_stderr = stderr.decode(errors="replace")
    exit_code = proc.returncode

    try:
        parsed = json.loads(raw_stdout.strip().splitlines()[-1]) if raw_stdout.strip() else None
    except Exception:
        parsed = None

    if parsed is None:
        # No valid protocol response at all - this includes a seccomp
        # kill, an OOM kill, or any other way the container terminated
        # without ever reaching entrypoint.py's final print(). Recorded
        # as a protocol error, never silently treated as "no result."
        return SandboxResult(
            exit_code=exit_code, raw_stdout=raw_stdout, raw_stderr=raw_stderr,
            protocol_error=f"sandbox produced no valid JSON response (exit_code={exit_code})",
        )

    return SandboxResult(
        exit_code=exit_code,
        result=parsed.get("result"),
        error=parsed.get("error"),
        capability_requests=parsed.get("capability_requests", []),
        raw_stdout=raw_stdout,
        raw_stderr=raw_stderr,
    )


async def _kill_and_reap(container_name: str, proc: asyncio.subprocess.Process) -> None:
    kill = await asyncio.create_subprocess_exec(
        "docker", "kill", container_name,
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    await kill.wait()
    try:
        await asyncio.wait_for(proc.wait(), timeout=5)
    except asyncio.TimeoutError:
        proc.kill()
