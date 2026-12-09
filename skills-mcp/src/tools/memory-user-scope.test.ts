// WP5 isolation: memory_recall / memory_forget only ever search the user
// the session was opened for (?userId=), and refuse without one.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { registerMemoryRecall } from "./memory-recall.js";
import { registerMemoryForget } from "./memory-forget.js";

const config = { memoryEngineUrl: "http://memory-engine.test" } as Config;
type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

function capture(register: (s: McpServer) => void): Handler {
  let handler: Handler | undefined;
  register({ registerTool: (_n: string, _d: unknown, h: Handler) => { handler = h; } } as unknown as McpServer);
  return handler!;
}

const realFetch = globalThis.fetch;
let bodies: Array<Record<string, unknown>> = [];
function fakeFetch(response: unknown) {
  bodies = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    bodies.push(JSON.parse(init?.body ?? "{}"));
    return new Response(JSON.stringify(response), { status: 200 });
  }) as typeof fetch;
}
afterEach(() => { globalThis.fetch = realFetch; });

test("memory_recall sends the session's user and refuses without one", async () => {
  fakeFetch({ results: [] });
  const scoped = capture((s) => registerMemoryRecall(s, config, "u-7"));
  await scoped({ query: "where do I live" });
  assert.equal(bodies[0].userId, "u-7");

  const unscoped = capture((s) => registerMemoryRecall(s, config, undefined));
  const res = await unscoped({ query: "where do I live" });
  assert.equal(res.isError, true);
  assert.equal(bodies.length, 1, "no request without a user");
});

test("memory_forget sends the session's user and refuses without one", async () => {
  fakeFetch({ matches: [] });
  await capture((s) => registerMemoryForget(s, config, "u-7"))({ query: "the dog claim" });
  assert.equal(bodies[0].userId, "u-7");
  const res = await capture((s) => registerMemoryForget(s, config))({ query: "the dog claim" });
  assert.equal(res.isError, true);
  assert.equal(bodies.length, 1);
});
