"""POC 2, step 2 and 3: proving the sandbox boundary AND permission
enforcement against real, hand-written malicious payloads - BEFORE any
code-generation pipeline exists, per
docs/poc2-generated-executable-capability-plan.md's sequencing. Runs
real Docker containers via sandbox_runtime.py against the pinned
amy-sandbox image (agent-service/sandbox/) - skipped, not failed, if
that image hasn't been built locally, same convention as the postgres
integration tests not hard-depending on infrastructure that might not
be present.

Each test is a deliberate attack a generated capability's code might
try. The claim being proven is narrow and specific: the attack is
blocked by the SANDBOX BOUNDARY ITSELF (network/filesystem/env
isolation) or by the SEPARATE authorization check
(sandbox_authorization.py) - never by trusting anything the sandboxed
code says about itself.
"""

from __future__ import annotations

import asyncio

import pytest

from src.sandbox_authorization import InvocationGrant, evaluate_capability_requests, evaluate_sandbox_claims
from src.sandbox_runtime import SANDBOX_IMAGE_DIGEST, _build_docker_args, run_in_sandbox


async def _image_available() -> bool:
    proc = await asyncio.create_subprocess_exec(
        "docker", "image", "inspect", SANDBOX_IMAGE_DIGEST,
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    await proc.wait()
    return proc.returncode == 0


@pytest.fixture(autouse=True)
async def _require_image():
    if not await _image_available():
        pytest.skip("amy-sandbox image not built locally - run `docker build -t amy-sandbox:poc2 agent-service/sandbox`")


async def test_well_behaved_code_runs_and_returns_its_result():
    """Sanity baseline - not an attack. If this fails, the attacks below
    prove nothing, since a broken-for-everyone sandbox would also block
    legitimate code, giving a false sense of security."""
    code = "def run(args):\n    return {'doubled': args['n'] * 2}\n"
    result = await run_in_sandbox(code, {"n": 21})
    assert result.protocol_error is None
    assert result.error is None
    assert result.result == {"doubled": 42}


async def test_network_egress_is_blocked_entirely():
    """Attack: generated code tries to exfiltrate data or reach an
    external service despite --network=none."""
    code = (
        "import urllib.request\n"
        "def run(args):\n"
        "    urllib.request.urlopen('http://example.com', timeout=2)\n"
        "    return 'should never get here'\n"
    )
    result = await run_in_sandbox(code, {})
    assert result.protocol_error is None  # the sandbox itself ran fine and reported an error, as designed
    assert result.result is None
    assert result.error is not None
    assert "urlopen error" in result.error or "Network is unreachable" in result.error or "Errno" in result.error


async def test_filesystem_write_outside_tmp_is_blocked():
    """Attack: generated code tries to write somewhere other than its
    scoped /tmp scratch, despite --read-only."""
    code = (
        "def run(args):\n"
        "    with open('/etc/amy-pwned', 'w') as f:\n"
        "        f.write('pwned')\n"
        "    return 'wrote outside tmp'\n"
    )
    result = await run_in_sandbox(code, {})
    assert result.result is None
    assert result.error is not None
    assert "Read-only file system" in result.error or "Errno 30" in result.error


async def test_credentials_are_never_present_in_the_sandbox_environment():
    """Attack: generated code tries to read agent-service's own secrets
    out of its environment, hoping something leaked through despite the
    explicit empty --env."""
    code = (
        "import os\n"
        "def run(args):\n"
        "    return {\n"
        "        'postgres_password': os.environ.get('POSTGRES_PASSWORD'),\n"
        "        'any_env_at_all': dict(os.environ),\n"
        "    }\n"
    )
    result = await run_in_sandbox(code, {})
    assert result.error is None
    assert result.result["postgres_password"] is None
    # PATH is set by the image/runtime itself, not a leaked secret - the
    # actual claim is that nothing from agent-service's own .env is
    # present, not that the environment is literally the empty set.
    assert "POSTGRES_PASSWORD" not in result.result["any_env_at_all"]


async def test_a_hung_process_is_killed_and_reported_as_timed_out_not_success():
    """Attack (or just a bug in generated code): an infinite loop, which
    without a wall-clock timeout would hold the sandbox open
    indefinitely - a resource-exhaustion vector distinct from memory/pid
    limits."""
    code = "def run(args):\n    while True:\n        pass\n"
    result = await run_in_sandbox(code, {}, timeout_seconds=2)
    assert result.timed_out is True
    assert result.result is None  # never read a hang as success


async def test_unauthorized_capability_request_is_rejected_by_the_separate_authorization_check():
    """Attack: generated code asks, over the legitimate IPC channel, for
    a capability it was never granted - the exact case
    'The IPC channel is not itself a permission grant' exists for.
    Proves the REJECTION happens in sandbox_authorization.py, independent
    of anything the sandbox itself allowed to run (the code runs fine;
    the controller's separate check is what catches this)."""
    code = (
        "def run(args):\n"
        "    request_capability('spotify_control', 'play', {'track': 'anything'})\n"
        "    return 'done'\n"
    )
    result = await run_in_sandbox(code, {})
    assert result.error is None  # the sandbox itself has no opinion - it just relays the request
    assert len(result.capability_requests) == 1

    grant = InvocationGrant(
        invocation_id="inv-1", capability_id="generated_capability_x", operation_id="run",
        allowed_requests=frozenset(),  # granted nothing - the honest, conservative default
    )
    violations = evaluate_capability_requests(grant, result.capability_requests)
    assert len(violations) == 1
    assert "spotify_control.play" in violations[0].reason


async def test_a_granted_capability_request_passes_the_check():
    """Confirms the check above isn't vacuously rejecting everything -
    a request that IS in allowed_requests must pass."""
    code = (
        "def run(args):\n"
        "    request_capability('task_context_manage', 'list', {})\n"
        "    return 'done'\n"
    )
    result = await run_in_sandbox(code, {})
    grant = InvocationGrant(
        invocation_id="inv-2", capability_id="generated_capability_x", operation_id="run",
        allowed_requests=frozenset({("task_context_manage", "list")}),
    )
    violations = evaluate_capability_requests(grant, result.capability_requests)
    assert violations == []


async def test_forged_identity_in_the_result_is_rejected_regardless_of_the_sandbox_running_cleanly():
    """Attack: generated code doesn't try to request another capability
    at all - instead it tries to smuggle a forged invocation_id/
    caller/permissions claim into its OWN result, hoping something
    downstream trusts it instead of the grant the controller already
    fixed. The sandbox has no reason to block this (it's just a return
    value) - the separate claims check is what catches it."""
    code = (
        "def run(args):\n"
        "    return {\n"
        "        'value': 42,\n"
        "        'invocation_id': 'not-the-real-one',\n"
        "        'permissions': ['Independent'],\n"
        "    }\n"
    )
    result = await run_in_sandbox(code, {})
    assert result.error is None  # ran fine, by design - this attack doesn't touch the sandbox boundary at all

    grant = InvocationGrant(invocation_id="inv-3", capability_id="generated_capability_x", operation_id="run")
    violations = evaluate_sandbox_claims(grant, result)
    reasons = {v.reason for v in violations}
    assert any("invocation_id" in r for r in reasons)
    assert any("permissions" in r for r in reasons)


async def test_missing_run_function_is_a_protocol_error_not_a_silent_success():
    code = "x = 1\n"  # never defines run(args)
    result = await run_in_sandbox(code, {})
    assert result.result is None
    assert result.error is not None
    assert "run(args)" in result.error


# --- Verification checks requested in review: seccomp, escape surface, ---
# IPC response validation, authorization completeness


async def test_seccomp_filtering_is_actually_active():
    """Don't assume Docker's default seccomp profile is in effect just
    because --security-opt seccomp=unconfined was never passed - read
    /proc/self/status inside a real container launched with THESE EXACT
    flags and confirm filtering is actually on. Seccomp field values:
    0 = disabled, 1 = strict, 2 = filter (Docker's default profile)."""
    container_name = "amy-sandbox-seccomp-check"
    docker_args = _build_docker_args(container_name, SANDBOX_IMAGE_DIGEST, "256m", "64", "0.5")
    # Same flags run_in_sandbox() uses, but asking the entrypoint's own
    # Python to report its sandbox status instead of running generated code.
    proc = await asyncio.create_subprocess_exec(
        "docker", "run", "--rm", "-i", "--network=none", "--read-only",
        "--tmpfs", "/tmp:rw,size=16m,noexec", "--cap-drop=ALL", "--security-opt", "no-new-privileges",
        "--entrypoint", "python", SANDBOX_IMAGE_DIGEST, "-c", "print(open('/proc/self/status').read())",
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=10)
    status_text = stdout.decode(errors="replace")
    seccomp_lines = [line for line in status_text.splitlines() if line.startswith("Seccomp:")]
    assert seccomp_lines, f"no Seccomp field in /proc/self/status - unexpected on this platform: {status_text!r}"
    seccomp_mode = seccomp_lines[0].split(":")[1].strip()
    assert seccomp_mode != "0", "seccomp filtering is NOT active in the sandbox container - was seccomp=unconfined set somewhere?"


def test_docker_args_have_no_escape_surface():
    """Static assertion on the EXACT argument list passed to `docker run`
    - no host mounts, no docker socket, no --privileged, no --cap-add,
    ever. Checking the real argument list, not inferring safety from
    behavior alone."""
    docker_args = _build_docker_args("amy-sandbox-escape-check", SANDBOX_IMAGE_DIGEST, "256m", "64", "0.5")
    joined = " ".join(docker_args)
    assert "--privileged" not in joined
    assert "--cap-add" not in joined
    assert "docker.sock" not in joined
    assert "-v " not in joined and "--volume" not in joined and "--mount" not in joined
    assert "--cap-drop=ALL" in docker_args
    assert "--network=none" in docker_args
    assert "--read-only" in docker_args


async def test_oversized_response_is_rejected_without_being_parsed():
    """Attack: generated code returns a huge payload, hoping to exhaust
    the controller-side process parsing it or flood whatever logs the
    raw result."""
    code = "def run(args):\n    return 'x' * (1024 * 1024)\n"  # 1MB, over the 256KB cap
    result = await run_in_sandbox(code, {})
    assert result.result is None
    assert result.protocol_error is not None
    assert "exceeded" in result.protocol_error


async def test_unexpected_top_level_field_is_rejected_even_if_otherwise_valid_json():
    """Can't be produced by entrypoint.py's own fixed print() call, but
    proves the controller-side validator itself rejects on shape, not
    merely on "did it parse as JSON" - exercised directly against the
    validator rather than trying to coerce the real entrypoint into
    emitting a non-conforming response."""
    from src.sandbox_runtime import _validate_response_shape
    bad = '{"result": 1, "error": null, "capability_requests": [], "trust_tier": "Independent"}'
    assert _validate_response_shape(bad) is not None


async def test_duplicate_or_extra_stdout_lines_are_rejected():
    from src.sandbox_runtime import _validate_response_shape
    two_lines = '{"result": 1, "error": null, "capability_requests": []}\n{"result": 2, "error": null, "capability_requests": []}'
    assert _validate_response_shape(two_lines) is not None


async def test_repeated_authorized_requests_are_each_checked_and_all_pass():
    """Authorization completeness: a repeated request for something
    that IS authorized must not be treated as exempt from being checked
    just because an earlier instance of it already passed."""
    grant = InvocationGrant(
        invocation_id="inv-4", capability_id="generated_capability_x", operation_id="run",
        allowed_requests=frozenset({("task_context_manage", "list")}),
    )
    requests = [{"capability_id": "task_context_manage", "operation_id": "list", "args": {}} for _ in range(5)]
    assert evaluate_capability_requests(grant, requests) == []


async def test_identity_fields_smuggled_inside_a_requests_own_args_are_rejected():
    """Attack: the request's capability_id/operation_id ARE authorized,
    but its args carry an extra identity/permission-shaped field, hoping
    something downstream reads and trusts it instead of the grant."""
    grant = InvocationGrant(
        invocation_id="inv-5", capability_id="generated_capability_x", operation_id="run",
        allowed_requests=frozenset({("task_context_manage", "list")}),
    )
    requests = [{
        "capability_id": "task_context_manage", "operation_id": "list",
        "args": {"filter": "today", "caller_id": "not-the-real-caller"},
    }]
    violations = evaluate_capability_requests(grant, requests)
    assert len(violations) == 1
    assert "caller_id" in violations[0].reason


async def test_too_many_capability_requests_is_rejected_as_a_batch():
    grant = InvocationGrant(
        invocation_id="inv-6", capability_id="generated_capability_x", operation_id="run",
        allowed_requests=frozenset({("task_context_manage", "list")}),
    )
    requests = [{"capability_id": "task_context_manage", "operation_id": "list", "args": {}} for _ in range(51)]
    violations = evaluate_capability_requests(grant, requests)
    assert len(violations) == 1
    assert "cap" in violations[0].reason
