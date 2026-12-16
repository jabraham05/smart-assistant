// WP-STG stand-in for agent-service in the ID-0 step 3 checks: records the
// last request chat-ui forwarded (method, path, query, JSON body) so
// auth-check.mjs can see which userId reached "agent-service" (ID-T1).
import { createServer } from "node:http";

let last = null;
let count = 0;

createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/last") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...last, count }));
      return;
    }
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = { unparsed: raw.length }; }
    count++;
    last = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body };
    if (url.pathname === "/webhook") {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(JSON.stringify({ type: "item", content: "echo", metadata: { nodeName: "AI Agent" } }) + "\n");
    } else if (url.pathname === "/user-profile") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ userCard: [], userCardForAmy: [] }));
    } else {
      res.writeHead(404).end();
    }
  });
}).listen(3010, () => console.log("webhook-echo listening on :3010"));
