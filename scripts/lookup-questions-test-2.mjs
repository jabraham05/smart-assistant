#!/usr/bin/env node
// Second live test battery (2026-12-09, session amy-main): 30 NEW
// questions, distinct from scripts/lookup-questions-test.mjs's original
// 20, spanning science/geography facts, unit conversions, sports/pop
// culture, finance, tech specs, and a few deliberately ambiguous or
// unanswerable ones - to see how Amy finds (and fails to find) accurate
// information across a broader surface after Fixes #1-#3 and Stage 1
// observability.
//
// Usage: node scripts/lookup-questions-test-2.mjs [targetUrl]

const webhookUrl = process.argv[2] || process.env.AGENT_URL || "http://agent-service:3010/webhook";

const questions = [
  "What is the boiling point of water at sea level in Fahrenheit?",
  "How many moons does Jupiter have?",
  "What's the tallest mountain in the world?",
  "How many kilometers are in a marathon?",
  "Who wrote the novel 1984?",
  "What is the speed of light in a vacuum?",
  "Who is the current Secretary-General of the United Nations?",
  "What's the GDP of Japan?",
  "Who directed the movie Oppenheimer?",
  "What's the current interest rate set by the Federal Reserve?",
  "How many Grand Slam titles does Novak Djokovic have?",
  "What's the capital of Australia?",
  "Who won the most recent Academy Award for Best Picture?",
  "What's the current CEO of Tesla?",
  "How tall is the Eiffel Tower?",
  "What's the atomic number of gold?",
  "Who is the current Pope?",
  "What's the exchange rate between USD and Japanese Yen right now?",
  "What's the latest version of the iOS operating system?",
  "Who holds the world record for the 100m sprint?",
  "What's the population of the entire world right now?",
  "Who is the current Chancellor of Germany?",
  "What's the distance from Earth to the Moon?",
  "What's the current price of a gallon of gas in the US?",
  "Who wrote the Harry Potter series?",
  "What's the latest flagship graphics card from Nvidia?",
  "How many countries are in the United Nations?",
  "What's the freezing point of water in Celsius?",
  "Who is favored to win the next Super Bowl?",
  "What color is a flamingo and why?",
];

function parseEvents(text) {
  const events = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // skip malformed lines
    }
  }
  return events;
}

async function runQuestion(message) {
  const sessionId = `lookup-test2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const start = Date.now();
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Amy-Principal": "test", ...(process.env.AGENT_SERVICE_TOKEN ? { Authorization: `Bearer ${process.env.AGENT_SERVICE_TOKEN}` } : {}) },
    body: JSON.stringify({ chatInput: message, sessionId }),
  });
  const text = await res.text();
  const latencyMs = Date.now() - start;
  if (!res.ok) return { error: `HTTP ${res.status}: ${text.slice(0, 200)}`, latencyMs };

  const events = parseEvents(text);
  const classify = events.find((e) => e.type === "trace" && e.trace?.kind === "classify");
  const retryReasons = events
    .filter((e) => e.type === "trace" && e.trace?.kind === "retry")
    .map((e) => e.trace.reason);
  const toolCalls = events
    .filter((e) => e.type === "trace" && e.trace?.kind === "tool_call")
    .map((e) => ({ name: e.trace.name, args: e.trace.args }));
  // "item" is the actual streamed-final-reply event type (see
  // scripts/eval-harness.mjs's parseNdjsonReply) - confirmed live, not
  // "message". The LAST contiguous run of "item" events (after the last
  // retry, if any) is what the backend actually kept - a naive join of
  // every "item" event reproduces the retry-consumer bug this session
  // already found and fixed in the regression suite, so this reconstructs
  // the stream the way a correct client would.
  let finalMessage = "";
  let sinceLastRetry = "";
  for (const e of events) {
    if (e.type === "trace" && e.trace?.kind === "retry") {
      sinceLastRetry = "";
    } else if (e.type === "item" && e.content) {
      sinceLastRetry += e.content;
    }
  }
  finalMessage = sinceLastRetry.trim();

  return {
    latencyMs,
    relevantGroups: classify?.trace.relevantGroups ?? null,
    multiTurn: classify?.trace.multiTurn ?? null,
    retryReasons,
    toolCalls,
    finalMessage,
  };
}

const results = [];
for (const [i, q] of questions.entries()) {
  process.stdout.write(`\n[${i + 1}/${questions.length}] ${q}\n`);
  try {
    const r = await runQuestion(q);
    results.push({ question: q, ...r });
    if (r.error) {
      console.log(`  ERROR: ${r.error}`);
      continue;
    }
    console.log(`  groups=${JSON.stringify(r.relevantGroups)} multiTurn=${r.multiTurn} latency=${r.latencyMs}ms retries=${JSON.stringify(r.retryReasons)}`);
    console.log(`  tools: ${r.toolCalls.map((t) => t.name).join(", ") || "(none)"}`);
    console.log(`  answer: ${r.finalMessage.slice(0, 300)}`);
  } catch (e) {
    console.log(`  THREW: ${e.message}`);
    results.push({ question: q, error: e.message });
  }
}

const outPath = `scripts/eval-fixtures/lookup-questions-test-2.results.${Date.now()}.json`;
try {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(outPath, JSON.stringify(results, null, 2));
  console.log(`\nWrote full results to ${outPath}`);
} catch {
  // best-effort only
}
