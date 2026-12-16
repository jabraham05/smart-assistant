"""Offline tests for staging/checks.py (no Docker). Synthetic data only: every
"production secret" here is made up. Run: python -I staging/checks_test.py"""
import copy
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
CHECKS = os.path.join(HERE, "checks.py")
FAKE_PROD_SECRET = "prodsecret-0123456789abcdef"

GOOD_CONFIG = {
    "name": "amy-staging",
    "networks": {"staging-net": {"internal": True}, "staging-egress": {}},
    "volumes": {"staging-postgres-data": {"name": "amy-staging_staging-postgres-data"}},
    "services": {
        "postgres": {"image": "amy-staging-postgres", "build": {"context": "."}, "networks": {"staging-net": None},
                     "volumes": [{"type": "volume", "source": "staging-postgres-data", "target": "/var/lib/postgresql/data"}],
                     "environment": {"POSTGRES_PASSWORD": "stagingpw-abcdef0123456789"}},
        "memory-engine": {"image": "amy-staging-memory-engine", "build": {"context": "."}, "networks": {"staging-net": None},
                          "environment": {"MEMORY_API_TOKENS": "agent-service:stagingtok-abcdef0123456789"}},
        "ollama-pull": {"image": "ollama/ollama", "profiles": ["pull"], "networks": {"staging-egress": None}},
    },
}
PROD_INSPECT = [{
    "Name": "/assistant-memory-engine-1",
    "Config": {"Labels": {"com.docker.compose.project": "assistant", "com.docker.compose.service": "memory-engine"},
               "Env": [f"POSTGRES_PASSWORD={FAKE_PROD_SECRET}", f"MEMORY_API_TOKENS=agent-service:{FAKE_PROD_SECRET}x",
                       "MEMORY_EMBEDDING_MODEL=nomic-embed-text"]},
}]


def run_config(cfg, env_text="STAGING_POSTGRES_PASSWORD=stagingpw-abcdef0123456789\n", prod=PROD_INSPECT):
    with tempfile.TemporaryDirectory() as d:
        paths = {}
        for name, content in (("cfg.json", json.dumps(cfg)), ("env", env_text), ("prod.json", json.dumps(prod))):
            paths[name] = os.path.join(d, name)
            with open(paths[name], "w", encoding="utf-8") as f:
                f.write(content)
        p = subprocess.run([sys.executable, "-I", CHECKS, "config", paths["cfg.json"], paths["env"], paths["prod.json"]],
                           capture_output=True, text=True)
        return p.returncode, p.stdout


class ConfigCheck(unittest.TestCase):
    def test_good_config_passes(self):
        code, out = run_config(GOOD_CONFIG)
        self.assertEqual(code, 0, out)

    def test_production_secret_in_env_staging_fails_without_printing_it(self):
        code, out = run_config(GOOD_CONFIG, env_text=f"STAGING_POSTGRES_PASSWORD={FAKE_PROD_SECRET}\n")
        self.assertEqual(code, 1, out)
        self.assertIn("LEAKED: POSTGRES_PASSWORD", out)
        self.assertNotIn(FAKE_PROD_SECRET, out)

    def test_production_token_secret_part_in_config_fails(self):
        cfg = copy.deepcopy(GOOD_CONFIG)
        cfg["services"]["memory-engine"]["environment"]["MEMORY_API_TOKENS"] = f"agent-service:{FAKE_PROD_SECRET}x"
        code, out = run_config(cfg)
        self.assertEqual(code, 1, out)
        self.assertIn("MEMORY_API_TOKENS", out)

    def test_shared_caller_name_is_not_a_leak(self):
        # "agent-service" appears in both token lists; only the secret part counts.
        code, out = run_config(GOOD_CONFIG)
        self.assertNotIn("LEAKED", out)

    def test_non_internal_runtime_network_fails(self):
        cfg = copy.deepcopy(GOOD_CONFIG)
        cfg["networks"]["staging-net"]["internal"] = False
        self.assertEqual(run_config(cfg)[0], 1)

    def test_published_port_fails(self):
        cfg = copy.deepcopy(GOOD_CONFIG)
        cfg["services"]["memory-engine"]["ports"] = [{"target": 3007, "published": "3007"}]
        self.assertEqual(run_config(cfg)[0], 1)

    def test_bind_mount_fails(self):
        cfg = copy.deepcopy(GOOD_CONFIG)
        cfg["services"]["memory-engine"]["volumes"] = [{"type": "bind", "source": "/c/Users/x/.env", "target": "/x", "read_only": True}]
        self.assertEqual(run_config(cfg)[0], 1)

    def test_external_network_fails(self):
        cfg = copy.deepcopy(GOOD_CONFIG)
        cfg["networks"]["assistant-net"] = {"external": True}
        self.assertEqual(run_config(cfg)[0], 1)

    def test_runtime_service_on_egress_fails(self):
        cfg = copy.deepcopy(GOOD_CONFIG)
        cfg["services"]["memory-engine"]["networks"] = {"staging-net": None, "staging-egress": None}
        self.assertEqual(run_config(cfg)[0], 1)

    def test_production_image_tag_fails(self):
        cfg = copy.deepcopy(GOOD_CONFIG)
        cfg["services"]["memory-engine"]["image"] = "assistant-memory-engine"
        self.assertEqual(run_config(cfg)[0], 1)

    def test_no_production_containers_fails_closed(self):
        self.assertEqual(run_config(GOOD_CONFIG, prod=[])[0], 1)


def run_targets(prod, staging):
    with tempfile.TemporaryDirectory() as d:
        pp, sp = os.path.join(d, "prod.json"), os.path.join(d, "staging.json")
        for path, content in ((pp, prod), (sp, staging)):
            with open(path, "w", encoding="utf-8") as f:
                json.dump(content, f)
        p = subprocess.run([sys.executable, "-I", CHECKS, "targets", pp, sp], capture_output=True, text=True)
        return json.loads(p.stdout)


def staging_container(svc, ip):
    return {"Name": f"/amy-staging-{svc}-1",
            "Config": {"Labels": {"com.docker.compose.project": "amy-staging", "com.docker.compose.service": svc}},
            "NetworkSettings": {"Networks": {"amy-staging_staging-net": {"IPAddress": ip, "Gateway": "172.30.0.1"}}}}


PROD_AGENT = [{"Name": "/assistant-agent-service-1",
               "Config": {"Labels": {"com.docker.compose.project": "assistant", "com.docker.compose.service": "agent-service"},
                          "ExposedPorts": {"3010/tcp": {}}},
               "NetworkSettings": {"Ports": {"3010/tcp": [{"HostIp": "127.0.0.1", "HostPort": "3010"}]},
                                   "Networks": {"assistant_assistant-net": {"IPAddress": "172.20.0.9"}}}}]


class TargetsForIdStep1(unittest.TestCase):
    def test_agent_profile_adds_positive_controls(self):
        t = run_targets(PROD_AGENT, [staging_container("memory-engine", "172.30.0.3"),
                                     staging_container("agent-service", "172.30.0.4"),
                                     staging_container("redis", "172.30.0.5")])
        hosts = {c["host"] for c in t["mustConnect"]}
        self.assertTrue({"agent-service", "redis"} <= hosts)

    def test_no_agent_controls_without_agent_profile(self):
        t = run_targets(PROD_AGENT, [staging_container("memory-engine", "172.30.0.3")])
        self.assertFalse({"agent-service", "redis"} & {c["host"] for c in t["mustConnect"]})

    def test_production_agent_service_and_its_host_port_must_fail(self):
        t = run_targets(PROD_AGENT, [staging_container("memory-engine", "172.30.0.3")])
        fails = {(c["host"], c["port"]) for c in t["mustFail"]}
        self.assertIn(("172.20.0.9", 3010), fails)                  # production container itself
        self.assertIn(("host.docker.internal", 3010), fails)       # the host-published port
        self.assertIn("assistant-agent-service-1", t["mustNotResolve"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
