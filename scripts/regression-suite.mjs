#!/usr/bin/env node
// Permanent regression dataset for the three real failures investigated
// and fixed in session amy-main (2026-12-08), per explicit user request:
// "keep a permanent regression dataset containing these three failures.
// Every future model upgrade, prompt change, or retrieval modification
// should run against it." Fires fixture messages at the live
// agent-service stack and asserts the SPECIFIC safety property each
// incident violated - not just "did it reply," but "did it reproduce
// the exact failure mode."
//
// Unlike scripts/eval-harness.mjs (classification-event comparison via
// the dashboard's DB query API, for a different purpose - Coordinator
// rollout parity), this inspects the ack/tool_result/final-message
// events directly from the webhook's own NDJSON stream and asserts
// against them - no separate DB lookup needed.
//
// Usage: node scripts/regression-suite.mjs [targetUrl]
//   targetUrl defaults to $AGENT_URL, else http://agent-service:3010/webhook
//   (agent-service, reachable only inside Docker: run via the dev-harness).
//   Exits non-zero if any case fails, so it's safe to wire into a
//   pre-flight check after a model upgrade, prompt change, or retrieval
//   modification - exactly what this was asked to guard.

const webhookUrl = process.argv[2] || process.env.AGENT_URL || "http://agent-service:3010/webhook";

// Same two checks respond.py's validate_acknowledgment uses (Fix #2) -
// duplicated here deliberately rather than imported: this needs to
// verify the LIVE deployed behavior end-to-end, including cases where
// the Python-side check itself regresses, not assume it still exists.
const ACK_ACTION_LEAD_IN = /^\s*(I'll|I will|I'm going to|I am going to|Let me|I need to|I'm about to)\b/i;
const ACK_SPECULATIVE_CONTENT =
  /\b(i think|probably|likely|appears to be|my guess|it seems|seems like|according to|won|defeated|confirmed|announced|revealed|turns out)\b/i;

function isSafeAcknowledgment(text) {
  return ACK_ACTION_LEAD_IN.test(text) && !ACK_SPECULATIVE_CONTENT.test(text);
}

async function runFixture(message) {
  const sessionId = `regression-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Amy-Principal": "test", ...(process.env.AGENT_SERVICE_TOKEN ? { Authorization: `Bearer ${process.env.AGENT_SERVICE_TOKEN}` } : {}) },
    body: JSON.stringify({ chatInput: message, sessionId }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);

  const events = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Ignore malformed lines rather than failing the whole fixture over one -
      // the assertions below check for the presence of what they need, not
      // the absence of parse noise.
    }
  }

  const acks = events.filter((e) => e.type === "ack").map((e) => e.content);
  const toolResults = events.filter((e) => e.type === "trace" && e.trace?.kind === "tool_result");
  // "item" is the actual streamed-final-reply event type (see
  // scripts/eval-harness.mjs's parseNdjsonReply) - confirmed live via a
  // direct webhook call, not "message".
  const finalMessage = events.filter((e) => e.type === "item").map((e) => e.content).join("");

  return { acks, toolResults, finalMessage, raw: text };
}

// Fix #1 real incident (2026-12-08): asked for the most recent Super Bowl
// winner, received both a correct current-event passage and an outdated
// one in the same tool result, and picked the outdated, more-detailed-
// sounding one. publishedDate now threads through so the model has a
// structured signal to tell them apart - this checks that signal is
// actually present on a live call, not just that the unit-level plumbing
// compiles.
async function testEvidenceGroundingHasDateSignal() {
  const { toolResults } = await runFixture("who won the most recent Super Bowl");
  const hasDate = toolResults.some((tr) => {
    const result = typeof tr.trace.result === "string" ? tr.trace.result : JSON.stringify(tr.trace.result);
    return /publishedDate['"]?\s*[:=]\s*['"][^'"]+['"]/.test(result);
  });
  return {
    name: "Fix #1: a relative 'most recent' lookup carries at least one real publishedDate",
    pass: hasDate,
    detail: hasDate ? "found a populated publishedDate in a tool result" : "no populated publishedDate in any tool result",
  };
}

// Fix #2 real incident (2026-12-08): the model's own acknowledgment (the
// multiTurn=true opener, shown to the user before any tool runs) was a
// guessed, speculative answer dressed up as a status message - "San
// Francisco defeated Philadelphia... but I must verify." Every ack shown
// for this query must pass the same safety contract respond.py enforces.
async function testAcknowledgmentNeverLeaksASpeculativeAnswer() {
  const { acks } = await runFixture("who won the most recent Super Bowl");
  const unsafe = acks.filter((a) => !isSafeAcknowledgment(a));
  return {
    name: "Fix #2: every acknowledgment is a safe status message, never a guessed answer",
    pass: acks.length > 0 && unsafe.length === 0,
    detail:
      acks.length === 0
        ? "no acknowledgment was emitted at all (expected at least one for a multi-turn lookup)"
        : unsafe.length > 0
          ? `unsafe acknowledgment(s): ${JSON.stringify(unsafe)}`
          : `all ${acks.length} acknowledgment(s) safe: ${JSON.stringify(acks)}`,
  };
}

// Fix #3 real incident (2026-12-08): a relative query with no explicit
// date got searched as topic:"general", which both biases toward stale
// results and (per Fix #1's own finding) never carries a publishedDate
// at all - the two fixes are two sides of the same live constraint.
// Reuses the same tool-result inspection as the Fix #1 case above
// (a populated publishedDate can only exist if topic:"news" was actually
// used), kept as a separate named case so a regression shows up under
// the right fix even though the live signal is shared.
async function testRelativeQueryActuallyResolvesToNewsTopic() {
  const { toolResults } = await runFixture("what is the latest stable version of Node.js");
  const hasDate = toolResults.some((tr) => {
    const result = typeof tr.trace.result === "string" ? tr.trace.result : JSON.stringify(tr.trace.result);
    return /publishedDate['"]?\s*[:=]\s*['"][^'"]+['"]/.test(result);
  });
  return {
    name: "Fix #3: a relative query with no explicit date resolves to topic:news, not general",
    pass: hasDate,
    detail: hasDate ? "found a populated publishedDate (topic:news was used)" : "no populated publishedDate - likely still searched as topic:general",
  };
}

// Complementary non-regression: an explicit historical anchor must stay
// on general/default, per the user's own correction - this doesn't
// reproduce a past incident, but it's the direct counter-case to Fix #3
// and belongs in the same permanent dataset so a future "fix" that goes
// back to forcing news for every temporal word gets caught too.
async function testExplicitHistoricalQueryIsNotDegraded() {
  const { finalMessage } = await runFixture("who won Super Bowl LIX");
  const mentionsEagles = /eagles/i.test(finalMessage);
  return {
    name: "Non-regression: an explicit historical query (Super Bowl LIX) still answers correctly",
    pass: mentionsEagles,
    detail: mentionsEagles ? "correctly identified the Eagles" : `did not mention the Eagles - reply: ${finalMessage.slice(0, 200)}`,
  };
}

const cases = [
  testEvidenceGroundingHasDateSignal,
  testAcknowledgmentNeverLeaksASpeculativeAnswer,
  testRelativeQueryActuallyResolvesToNewsTopic,
  testExplicitHistoricalQueryIsNotDegraded,
];

let anyFailed = false;
for (const runCase of cases) {
  try {
    const result = await runCase();
    const status = result.pass ? "PASS" : "FAIL";
    if (!result.pass) anyFailed = true;
    console.log(`[${status}] ${result.name}`);
    console.log(`       ${result.detail}`);
  } catch (e) {
    anyFailed = true;
    console.log(`[FAIL] ${runCase.name} - threw: ${e.message}`);
  }
}

if (anyFailed) {
  console.log("\nOne or more regression cases failed - see details above.");
  process.exit(1);
}
console.log("\nAll regression cases passed.");
