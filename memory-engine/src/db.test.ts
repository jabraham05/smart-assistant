import { test } from "node:test";
import assert from "node:assert/strict";
import { assertUserId, hybridSearchMemory } from "./db.js";
import type { Config } from "./config.js";

// Isolation is a retrieval boundary (WP5): there is no unscoped search.
test("search refuses to run without a user, before touching the database", async () => {
  for (const bad of [undefined, null, "", "   ", 42]) {
    assert.throws(() => assertUserId(bad), /userId is required/);
  }
  assert.doesNotThrow(() => assertUserId("u1"));
  const unreachable = { postgres: { host: "db.invalid", port: 1, database: "x", user: "x", password: "x" } } as Config;
  await assert.rejects(
    () => hybridSearchMemory(unreachable, [0], "q", { topK: 5, userId: "" }),
    /userId is required/,
  );
});
