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
scoped tmpfs, all capabilities dropped, no-new-privileges, non-root, no
mounted secrets/env vars at all, resource limits, and a wall-clock
timeout. It feeds the generated code + arguments over stdin and reads
exactly one JSON line back over stdout, per sandbox/entrypoint.py's
fixed protocol - that entire response is treated as untrusted input:
size-capped, schema-validated against an exact expected shape (no
unrecognized top-level or per-request fields), never partially trusted
because it happened to parse as JSON.

Seccomp: this container applies Docker's bundled default seccomp
profile - not overridden with `unconfined`, and not explicitly supplied
as a project-owned profile file either, which would be the stronger
version of this decision. test_sandbox_runtime_adversarial.py's
`test_seccomp_filtering_is_actually_active` VERIFIES this at runtime
(reads `/proc/self/status` inside a real container with these exact
flags) rather than assuming Docker's default is in effect, specifically
because an assumption here isn't the same claim as a confirmed one.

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
SANDBOX_IMAGE_DIGEST = "amy-sandbox@sha256:6046fedb47cba2563115ca64593bd49fe3bde9f3f95a54d4768bc5b5805cc5e2"

DEFAULT_TIMEOUT_SECONDS = 10
DEFAULT_MEMORY_LIMIT = "256m"
DEFAULT_PIDS_LIMIT = "64"
DEFAULT_CPUS = "0.5"

# The entire sandbox response is untrusted input, same as anything else
# the sandboxed process sends - treated accordingly: bounded size,
# exact expected shape, no unrecognized fields silently passed through.
MAX_RESPONSE_BYTES = 256 * 1024
MAX_CAPABILITY_REQUESTS = 50
_ALLOWED_TOP_LEVEL_KEYS = {"result", "error", "capability_requests"}
_ALLOWED_REQUEST_KEYS = {"capability_id", "operation_id", "args"}


def _build_docker_args(container_name: str, image: str, memory_limit: str, pids_limit: str, cpus: str) -> list[str]:
    """Split out from run_in_sandbox() so the escape-surface tests can
    assert directly on the exact argument list actually passed to
    `docker run` - no host mounts, no docker socket, no --privileged, no
    --cap-add, ever - rather than only inferring it from behavior."""
    return [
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
        # No -v/--mount, no --privileged, no --cap-add, no docker.sock -
        # deliberately absent, not merely unused by this POC.
        image,
    ]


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
    docker_args = _build_docker_args(container_name, image, memory_limit, pids_limit, cpus)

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

    exit_code = proc.returncode

    if len(stdout) > MAX_RESPONSE_BYTES:
        # Oversized-response attack: truncate before even decoding/
        # parsing - a multi-megabyte "result" is itself a rejection, not
        # something to parse and then discard.
        return SandboxResult(
            exit_code=exit_code, raw_stderr=stderr.decode(errors="replace"),
            protocol_error=f"sandbox response exceeded {MAX_RESPONSE_BYTES} bytes - rejected without parsing",
        )

    raw_stdout = stdout.decode(errors="replace")
    raw_stderr = stderr.decode(errors="replace")

    protocol_error = _validate_response_shape(raw_stdout)
    if protocol_error is not None:
        return SandboxResult(exit_code=exit_code, raw_stdout=raw_stdout, raw_stderr=raw_stderr, protocol_error=protocol_error)

    parsed = json.loads(raw_stdout.strip().splitlines()[-1])
    return SandboxResult(
        exit_code=exit_code,
        result=parsed.get("result"),
        error=parsed.get("error"),
        capability_requests=parsed.get("capability_requests", []),
        raw_stdout=raw_stdout,
        raw_stderr=raw_stderr,
    )


def _validate_response_shape(raw_stdout: str) -> str | None:
    """The entire sandbox response is untrusted input - validated for
    exact expected shape, not merely "is it JSON." Returns a
    protocol_error string if anything is wrong, None if the response is
    acceptable to parse and use. Never raises - a malformed response is
    data to report, not an exception to propagate."""
    if not raw_stdout.strip():
        return "sandbox produced no output at all (no valid JSON response)"

    lines = [line for line in raw_stdout.strip().splitlines() if line.strip()]
    if len(lines) != 1:
        # Exactly one line is expected per the fixed protocol - more than
        # one (even if the last one happens to parse) means something
        # wrote to the real stdout that shouldn't have, including a
        # second, duplicate "final" response.
        return f"sandbox wrote {len(lines)} lines to stdout, expected exactly 1 (duplicate or unexpected output)"

    try:
        parsed = json.loads(lines[0])
    except Exception as exc:
        return f"sandbox's single stdout line was not valid JSON: {exc}"

    if not isinstance(parsed, dict):
        return f"sandbox response was valid JSON but not an object (got {type(parsed).__name__})"

    unexpected_keys = set(parsed.keys()) - _ALLOWED_TOP_LEVEL_KEYS
    if unexpected_keys:
        return f"sandbox response had unexpected top-level field(s): {sorted(unexpected_keys)}"

    capability_requests = parsed.get("capability_requests", [])
    if not isinstance(capability_requests, list):
        return "sandbox response's capability_requests was not a list"
    if len(capability_requests) > MAX_CAPABILITY_REQUESTS:
        return f"sandbox response declared {len(capability_requests)} capability_requests, exceeding the {MAX_CAPABILITY_REQUESTS} cap"
    for i, request in enumerate(capability_requests):
        if not isinstance(request, dict):
            return f"capability_requests[{i}] was not an object"
        unexpected = set(request.keys()) - _ALLOWED_REQUEST_KEYS
        if unexpected:
            return f"capability_requests[{i}] had unexpected field(s): {sorted(unexpected)}"
        if not isinstance(request.get("capability_id"), str) or not isinstance(request.get("operation_id"), str):
            return f"capability_requests[{i}] is missing a string capability_id/operation_id"

    return None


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
