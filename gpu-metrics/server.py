"""gpu-metrics: a tiny read-only HTTP wrapper around nvidia-smi.

Amy's Display (docs/amy-display.md) shows live GPU utilisation, temperature,
VRAM and power. event-bus can't run nvidia-smi itself - its image is Alpine
(musl), and the nvidia-smi the NVIDIA container runtime injects needs glibc -
so this sidecar, given the same GPU reservation as ollama, answers
GET /gpu with the current reading. No GPU memory is allocated; nvidia-smi
only queries the driver.
"""

import json
import subprocess
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FIELDS = [
    ("index", int),
    ("name", str),
    ("utilization.gpu", float),
    ("temperature.gpu", float),
    ("memory.used", float),
    ("memory.total", float),
    ("power.draw", float),
    ("power.limit", float),
    ("fan.speed", float),
    ("clocks.sm", float),
]
KEYS = ["index", "name", "utilization", "temperature", "memoryUsedMiB", "memoryTotalMiB", "powerW", "powerLimitW", "fanPercent", "smClockMHz"]

_cache = {"at": 0.0, "body": b""}


def _num(raw, cast):
    raw = raw.strip()
    if cast is str:
        return raw
    try:
        return cast(raw)
    except ValueError:
        return None  # "[N/A]" on some boards (e.g. fan speed on laptops)


def read_gpus():
    out = subprocess.run(
        ["nvidia-smi", f"--query-gpu={','.join(f for f, _ in FIELDS)}", "--format=csv,noheader,nounits"],
        capture_output=True,
        text=True,
        timeout=5,
        check=True,
    ).stdout
    gpus = []
    for line in out.strip().splitlines():
        parts = line.split(",")
        if len(parts) != len(FIELDS):
            continue
        gpus.append({k: _num(v, cast) for k, v, (_, cast) in zip(KEYS, parts, FIELDS)})
    return gpus


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path not in ("/gpu", "/health"):
            self.send_error(404)
            return
        try:
            # 2s cache - several pollers at once cost one nvidia-smi call.
            if time.time() - _cache["at"] > 2:
                _cache["body"] = json.dumps({"sampledAt": time.time(), "gpus": read_gpus()}).encode()
                _cache["at"] = time.time()
            body, status = _cache["body"], 200
        except Exception as e:  # noqa: BLE001 - report any failure as JSON
            body, status = json.dumps({"error": str(e)}).encode(), 503
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):  # quiet - polled every 10s
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 3020), Handler).serve_forever()
