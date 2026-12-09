import { test } from "node:test";
import assert from "node:assert/strict";
import { CALLER_POLICIES, authenticate, parseActingUsers, parseTokens, type Caller } from "./auth.js";
import { verifySource, type StoredMessage } from "./provenance.js";
import type { NormalizedSource } from "./proposal.js";

const agent: Caller = { name: "agent-service", policy: CALLER_POLICIES["agent-service"] };
const ui: Caller = { name: "chat-ui", policy: CALLER_POLICIES["chat-ui"] };

const messages: Record<number, StoredMessage> = {
  10: { role: "user", userId: "u1", sessionId: "amy-main", content: "Actually I never lived in Springfield." },
  11: { role: "assistant", userId: "u1", sessionId: "amy-main", content: "You moved to Springfield last year." },
  12: { role: "user", userId: "u2", sessionId: "amy-main", content: "I live in Springfield." },
};
const lookup = async (id: number) => messages[id] ?? null;
const src = (o: Partial<NormalizedSource>): NormalizedSource => ({
  type: "conversation", table: null, ref: "amy-main", messageRef: "10", excerpt: null, ...o,
});

test("parseTokens/authenticate: known callers only, short secrets ignored, constant-time match", () => {
  const tokens = parseTokens("agent-service:aaaaaaaaaaaaaaaa1,bogus:bbbbbbbbbbbbbbbbbb,chat-ui:short");
  assert.equal(tokens.size, 1);
  assert.equal(authenticate(tokens, "Bearer aaaaaaaaaaaaaaaa1")?.name, "agent-service");
  assert.equal(authenticate(tokens, "Bearer aaaaaaaaaaaaaaaa2"), null);
  assert.equal(authenticate(tokens, undefined), null);
  assert.equal(parseTokens(undefined).size, 0);
});

test("parseActingUsers: explicit allow-list, empty means nobody", () => {
  assert.deepEqual([...parseActingUsers(" admin , ,u2")], ["admin", "u2"]);
  assert.equal(parseActingUsers(undefined).size, 0);
  assert.equal(parseActingUsers("").size, 0);
});

test("a verified user message gives human authority and the stored text as excerpt", async () => {
  const v = await verifySource(src({}), agent, "u1", lookup);
  assert.equal(v.verification, "verified_user");
  assert.equal(v.authority, "human");
  assert.equal(v.excerpt, messages[10].content);
  const quoted = await verifySource(src({ excerpt: "never   LIVED in springfield" }), agent, "u1", lookup);
  assert.equal(quoted.authority, "human", "whitespace/case-insensitive substring match");
});

test("fabricated excerpts, wrong user, wrong session, missing message => unverified, held as proposed", async () => {
  for (const [s, user, why] of [
    [src({ excerpt: "I work at Contoso" }), "u1", /excerpt does not appear/],
    [src({ messageRef: "12" }), "u1", /different user/],
    [src({ ref: "other-session" }), "u1", /claimed session/],
    [src({ messageRef: "999" }), "u1", /not found/],
    [src({ messageRef: "t1" }), "u1", /memory entry id/],
    [src({}), null, /no acting user/],
  ] as const) {
    const v = await verifySource(s, agent, user, lookup);
    assert.equal(v.authority, "inference");
    assert.equal(v.verification, "unverified");
    assert.equal(v.refusal, undefined, "ordinary conversation is downgraded, not refused");
    assert.equal(v.excerpt, null, "an unverified quote is never recorded as evidence");
    assert.match(v.note!, why);
  }
});

test("Amy's own reply is evidence of what Amy said, never human authority", async () => {
  const conv = await verifySource(src({ messageRef: "11" }), agent, "u1", lookup);
  assert.equal(conv.verification, "verified_assistant");
  assert.equal(conv.authority, "inference");
  const corr = await verifySource(src({ type: "human_correction", messageRef: "11" }), agent, "u1", lookup);
  assert.match(corr.refusal!, /user-authored/);
});

test("human_correction: refused unless verified, or from a logged-in human UI", async () => {
  const bad = await verifySource(src({ type: "human_correction", excerpt: "made up" }), agent, "u1", lookup);
  assert.match(bad.refusal!, /not verifiable/);
  const good = await verifySource(src({ type: "human_correction" }), agent, "u1", lookup);
  assert.equal(good.authority, "human");
  const fromUi = await verifySource(src({ type: "human_correction", messageRef: "", excerpt: "fixed in Amy Lab" }), ui, "u1", lookup);
  assert.equal(fromUi.verification, "human_ui");
  const uiNoUser = await verifySource(src({ type: "human_correction" }), ui, null, lookup);
  assert.ok(uiNoUser.refusal);
});

test("document/tool sources are caller-attested; model_inference is always inference", async () => {
  assert.equal((await verifySource(src({ type: "document" }), agent, null, lookup)).authority, "attested");
  assert.equal((await verifySource(src({ type: "model_inference" }), agent, "u1", lookup)).authority, "inference");
});
