import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { agentServiceHeaders, PRINCIPAL_HEADER } from "./agent-service-auth";

test("agentServiceHeaders: caller credential plus the verified principal", () => {
  const token = randomBytes(24).toString("hex");
  const prev = process.env.AGENT_SERVICE_TOKEN;
  try {
    process.env.AGENT_SERVICE_TOKEN = token;
    assert.deepEqual(agentServiceHeaders("owner-placeholder"), {
      Authorization: `Bearer ${token}`,
      [PRINCIPAL_HEADER]: "owner-placeholder",
    });
    assert.deepEqual(agentServiceHeaders(), { Authorization: `Bearer ${token}` });
    delete process.env.AGENT_SERVICE_TOKEN;
    // No token configured: no Authorization header (log mode records missing_credential).
    assert.deepEqual(agentServiceHeaders("owner-placeholder"), { [PRINCIPAL_HEADER]: "owner-placeholder" });
  } finally {
    if (prev === undefined) delete process.env.AGENT_SERVICE_TOKEN;
    else process.env.AGENT_SERVICE_TOKEN = prev;
  }
});
