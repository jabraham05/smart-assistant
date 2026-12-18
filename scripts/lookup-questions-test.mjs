#!/usr/bin/env node
// Ad-hoc live test battery (2026-12-08, session amy-main): 20 questions
// spanning recency-sensitive lookups, fixed historical facts, financial/
// numeric facts, and non-lookup control cases (weather/calculation,
// which should NOT go through knowledge_lookup at all) - run against the
// real deployed agent-service stack after Fixes #1-#3 to see how Amy
// actually does across a broad set, not just the three incident fixtures.
//
// Usage: node scripts/lookup-questions-test.mjs [targetUrl]

const webhookUrl = process.argv[2] || process.env.AGENT_URL || "http://agent-service:3010/webhook";

const questions = [
  "Who won the most recent Super Bowl?",
  "What is the latest stable version of Node.js?",
  "Who is the current CEO of OpenAI?",
  "What's the current price of Bitcoin?",
  "Who won Super Bowl LIX?",
  "What year did the Berlin Wall fall?",
  "What's the population of Tokyo?",
  "Who is the current Prime Minister of the UK?",
  "What's the latest iPhone model?",
  "What's the weather like in Seattle right now?",
  "What's 15% of 248?",
  "What was the most recent SpaceX launch?",
  "Who holds the record for most home runs in MLB history?",
  "What's the release date of GTA 6?",
  "What's the current exchange rate between USD and EUR?",
  "Who won the 2024 US presidential election?",
  "What's the latest stable version of Python?",
  "What's some notable news from today?",
  "Who is the reigning Wimbledon men's singles champion?",
  "What's the current unemployment rate in the US?",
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
  const sessionId = `lookup-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
  const acks = events.filter((e) => e.type === "ack").map((e) => e.content.trim());
  const toolCalls = events
    .filter((e) => e.type === "trace" && e.trace?.kind === "tool_call")
    .map((e) => ({ name: e.trace.name, args: e.trace.args }));
  // "item" is the actual streamed-final-reply event type - confirmed
  // live via a direct webhook call, not "message".
  const finalMessage = events.filter((e) => e.type === "item").map((e) => e.content).join("").trim();

  return {
    latencyMs,
    relevantGroups: classify?.trace.relevantGroups ?? null,
    multiTurn: classify?.trace.multiTurn ?? null,
    acks,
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
    console.log(`  groups=${JSON.stringify(r.relevantGroups)} multiTurn=${r.multiTurn} latency=${r.latencyMs}ms`);
    console.log(`  tools: ${r.toolCalls.map((t) => t.name).join(", ") || "(none)"}`);
    if (r.acks.length) console.log(`  ack: ${JSON.stringify(r.acks)}`);
    console.log(`  answer: ${r.finalMessage.slice(0, 300)}`);
  } catch (e) {
    console.log(`  THREW: ${e.message}`);
    results.push({ question: q, error: e.message });
  }
}

const outPath = `scripts/eval-fixtures/lookup-questions-test.results.${Date.now()}.json`;
try {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(outPath, JSON.stringify(results, null, 2));
  console.log(`\nWrote full results to ${outPath}`);
} catch {
  // best-effort only
}
