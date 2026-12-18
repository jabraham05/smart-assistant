// ID-0 step 1, S1-T2 (stream half). Runs INSIDE the staging dev-harness
// (piped into `node -` by scripts/staging.sh id0-step1). Node built-ins only.
//
// chat.mjs prints only the reply text and ignores {"type":"error"} events, so
// it exits 0 even when the turn failed. This sends one turn as the test
// identity and checks the raw NDJSON stream: HTTP 200, at least one AI Agent
// item with text, and no error event. Exit 0 only if all three hold.
const res = await fetch(process.env.AGENT_URL, {
  method: "POST",
  headers: { "content-type": "application/json", "x-amy-principal": "test", ...(process.env.AGENT_SERVICE_TOKEN ? { Authorization: `Bearer ${process.env.AGENT_SERVICE_TOKEN}` } : {}) },
  body: JSON.stringify({ chatInput: "Reply with the word ready.", sessionId: `stg-s1t2-${Date.now()}`, userId: "test" }),
});
const events = (await res.text())
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => { try { return JSON.parse(l); } catch { return { type: "unparseable" }; } });
const items = events.filter((e) => e.type === "item" && e.metadata?.nodeName === "AI Agent" && e.content).length;
const errors = events.filter((e) => e.type === "error" || e.type === "unparseable").map((e) => String(e.content ?? e.type).slice(0, 160));
console.log(`http ${res.status}, ${events.length} events, ${items} reply items, ${errors.length} errors${errors.length ? ": " + errors.join(" | ") : ""}`);
process.exit(res.status === 200 && items > 0 && errors.length === 0 ? 0 : 1);
