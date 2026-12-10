// /search with the retrieval flag off (legacy) and on (v2), with injected
// fakes. The database-backed version is in
// memory/interpretation.integration.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { searchRouter, type SearchDeps } from "./search-route.js";
import type { RetrievalResult } from "./retrieval/retrieve.js";

const row = {
  id: 1, session_id: "s1", role: "user", content: "I report to Morgan", domain: null, task_context_id: null,
  created_at: new Date("2025-01-01T00:00:00Z"), grounding: "user_stated", rrf_score: 0.5, keyword_overlap_count: 1, query_lexeme_count: 2,
};

async function serve(deps: Partial<SearchDeps>, fn: (call: (path: string, body?: unknown) => Promise<{ status: number; json: any }>) => Promise<void>) {
  const calls = { legacy: 0, retrieve: [] as unknown[], research: 0 };
  const app = express();
  app.use(express.json());
  app.use(searchRouter({
    mode: "legacy",
    embed: async () => [0.1],
    legacySearch: async () => { calls.legacy++; return [row] as never; },
    memoryDb: () => ({ query: async () => ({ rows: [] }) }) as never,
    researchDb: () => ({
      query: async (sql: string) => {
        calls.research++;
        return { rows: sql.includes("DISTINCT predicate") ? [{ predicate: "reports_to" }] : [] };
      },
    }) as never,
    retrieve: (async (_m: unknown, _r: unknown, _e: unknown, _q: unknown, o: unknown) => {
      calls.retrieve.push(o);
      return { items: [], ranked: [], view: { kind: "current" }, budget: { tokenBudget: 300, usedTokens: 0, maxItems: 5, skipped: 0 } } satisfies RetrievalResult;
    }) as never,
    ...deps,
  }));
  const server = app.listen(0);
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn(async (path, body) => {
      const r = body === undefined ? await fetch(root + path)
        : await fetch(root + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, json: await r.json() };
    });
  } finally {
    server.close();
  }
  return calls;
}

const good = { fromMemory: true, entities: [], relations: [], time: { view: "current", date: "" }, includeProposed: false };

test("flag off (legacy): the legacy response, byte for byte; an interpretation is ignored unread", async () => {
  const calls = await serve({}, async (call) => {
    const r = await call("/search", { query: "who is my manager", userId: "u1", interpretation: { garbage: true } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, {
      results: [{
        content: "I report to Morgan", role: "user", sessionId: "s1", domain: null, taskContextId: null,
        createdAt: "2025-01-01T00:00:00.000Z", score: 0.5, keywordOverlapCount: 1, queryLexemeCount: 2, grounding: "user_stated",
      }],
    });
  });
  assert.equal(calls.legacy, 1);
  assert.equal(calls.retrieve.length, 0);
});

test("both modes: no user, no search", async () => {
  for (const mode of ["legacy", "v2"] as const) {
    const calls = await serve({ mode }, async (call) => {
      assert.equal((await call("/search", { query: "q" })).status, 400);
      assert.equal((await call("/search", { query: "q", userId: "  " })).status, 400);
      assert.equal((await call("/interpretation-options", { message: "q" })).status, 400);
      assert.equal((await call("/interpretation-options", { userId: "u1" })).status, 400);
    });
    assert.equal(calls.legacy + calls.retrieve.length, 0);
  }
});

test("flag on (v2): a malformed interpretation is refused whole, before any retrieval", async () => {
  const calls = await serve({ mode: "v2" }, async (call) => {
    for (const interpretation of [{ ...good, userId: "u2" }, { ...good, entities: ["a", "b", "c", "d", "e"] }, { ...good, time: { view: "asOf", date: "soon" } }, "x"]) {
      const r = await call("/search", { query: "q", userId: "u1", interpretation });
      assert.equal(r.status, 400, JSON.stringify(interpretation));
      assert.match(r.json.error, /^invalid interpretation/);
    }
  });
  assert.equal(calls.retrieve.length, 0);
});

test("flag on (v2): the parsed interpretation and the user reach retrieval; no interpretation is plain v2", async () => {
  const calls = await serve({ mode: "v2" }, async (call) => {
    const r = await call("/search", { query: "q", userId: " u1 ", interpretation: good });
    assert.equal(r.status, 200);
    assert.equal(r.json.mode, "v2");
    assert.deepEqual(r.json.results, []);
    assert.equal((await call("/search", { query: "q", userId: "u1", topK: 3 })).status, 200);
  });
  const [withI, without] = calls.retrieve as Array<Record<string, any>>;
  assert.equal(withI.userId, "u1");
  assert.deepEqual(withI.interpretation, { ...good, time: { ...good.time, precision: "" } });
  assert.equal(without.interpretation, undefined);
  assert.equal(without.policy.maxItems, 3);
  assert.equal(calls.legacy, 0);
});

test("/interpretation-options reports the mode; legacy does no work", async () => {
  const legacy = await serve({ mode: "legacy" }, async (call) => {
    assert.deepEqual((await call("/interpretation-options", { userId: "u1", message: "q" })).json, { mode: "legacy", predicates: [], names: [] });
  });
  assert.equal(legacy.research, 0);
  await serve({ mode: "v2" }, async (call) => {
    assert.deepEqual((await call("/interpretation-options", { userId: "u1", message: "q" })).json, { mode: "v2", predicates: ["reports_to"], names: [] });
  });
});
