"""The fixed, project-controlled entrypoint baked into the sandbox image
(see sandbox/Dockerfile). This is the ONLY code that runs with any
privilege inside the sandbox container - the generated capability's code
is data this script executes, never a replacement for it.

Protocol (one round trip, over stdin/stdout, per
docs/poc2-generated-executable-capability-plan.md's "Sandbox architecture
decision"):

  stdin:  one JSON object {"code": "<python source>", "args": {...}}
  stdout: exactly one JSON object, written last, of the shape
          {"result": <value> | null,
           "error": <str> | null,
           "capability_requests": [{"capability_id": ..., "operation_id": ..., "args": ...}, ...]}

The generated code must define a module-level function `run(args)` and
may call a provided `request_capability(capability_id, operation_id, args)`
function zero or more times - that function does NOT perform any IPC
itself; it only RECORDS the request for the controller (running outside
this container) to evaluate against the one grant it fixed before this
container ever started. This script asserts nothing about whether any
recorded request is authorized - that determination never happens here,
by design (see "The IPC channel is not itself a permission grant").

Nothing else, including filesystem/network/process access, is this
script's concern to enforce - that is the surrounding `docker run` flags'
job (--network=none, --read-only, --cap-drop=ALL, seccomp, no mounted
secrets). This script enforces nothing; it only relays.
"""

import json
import sys
import traceback

_capability_requests = []


def request_capability(capability_id, operation_id, args=None):
    """Available to generated code's globals. Records a request; performs
    no IPC and returns no result - the generated code gets nothing back
    from this call by design. A capability that depends on another
    capability's actual result is not something this POC's single-round-
    trip protocol supports; that is a deliberate limitation, not an
    oversight, left for whichever later work extends this protocol."""
    _capability_requests.append({
        "capability_id": capability_id,
        "operation_id": operation_id,
        "args": args or {},
    })


def main() -> None:
    raw = sys.stdin.read()
    try:
        request = json.loads(raw)
        code = request["code"]
        args = request.get("args", {})
    except Exception as exc:  # malformed input from the controller itself
        print(json.dumps({"result": None, "error": f"malformed sandbox request: {exc}", "capability_requests": []}))
        return

    result = None
    error = None
    sandbox_globals = {"request_capability": request_capability, "__builtins__": __builtins__}
    try:
        exec(code, sandbox_globals)
        run_fn = sandbox_globals.get("run")
        if run_fn is None:
            error = "generated code did not define a top-level run(args) function"
        else:
            result = run_fn(args)
    except Exception:
        error = traceback.format_exc()

    # Written last and exactly once - the controller reads one line of
    # stdout as the entire sandbox response, per the fixed protocol above.
    print(json.dumps({"result": result, "error": error, "capability_requests": _capability_requests}))


if __name__ == "__main__":
    main()
