import type { Express } from "express";
import type { Config } from "../config.js";
import { startDisplayWatcher } from "./contextual.js";
import { DisplayManager } from "./manager.js";
import type { AutoPriority, DisplayCommand, SceneSource } from "./state.js";

// Amy's Display API (see docs/amy-display.md). Internal only, like the
// rest of event-bus - writers are skills-mcp's display_* tools and
// event-bus itself (contextual.ts); the only reader outside assistant-net
// is the Pi's kiosk browser, which goes through chat-ui's /api/display/*
// proxy (published port + display token).
//
//   GET  /display/state    current rendered display + a text description
//   GET  /display/catalog  views and block types Amy can use
//   GET  /display/stream   SSE: `event: display` with the full rendered
//                          display on connect and on every change
//   POST /display/command  {action, ...} - see state.ts's DisplayCommand

let manager: DisplayManager | undefined;

export function getDisplayManager(): DisplayManager | undefined {
  return manager;
}

const ACTIONS = new Set([
  "show_view",
  "show_content",
  "update_content",
  "clear_display",
  "set_duration",
  "show_notification",
  "dismiss_notifications",
  "pin",
]);

// The display_* tools' names map onto the same actions, so either works.
const ALIASES: Record<string, string> = {
  show: "show_content",
  update: "update_content",
  clear: "clear_display",
  notify: "show_notification",
  unpin: "pin",
};

// Default length of a "temporary" scene when no duration is given.
const DEFAULT_TEMPORARY_SECONDS = 5 * 60;

// HTTP body (snake_case, as the tool sends it) -> internal command.
export function parseCommand(body: Record<string, unknown>): DisplayCommand | string {
  const rawAction = typeof body.action === "string" ? body.action : "";
  const action = ALIASES[rawAction] ?? rawAction;
  if (!ACTIONS.has(action)) return `unknown action "${rawAction}"`;
  const source: SceneSource = body.source === "auto" ? "auto" : "user";
  const priority: AutoPriority | undefined =
    body.priority === "critical" || body.priority === "task" || body.priority === "result" ? body.priority : undefined;
  const rawDuration = body.duration_seconds ?? body.durationSeconds;
  let durationSeconds =
    rawDuration === null || rawDuration === 0 || rawDuration === "0"
      ? null
      : rawDuration === undefined
        ? undefined
        : Number(rawDuration);
  if (durationSeconds !== undefined && durationSeconds !== null && !Number.isFinite(durationSeconds)) {
    return "duration_seconds must be a number of seconds";
  }
  // Lifecycle: temporary (needs a duration - defaulted), persistent/live
  // (no expiry; live-ness comes from the content itself), pinned.
  const lifecycle = typeof body.lifecycle === "string" ? body.lifecycle.toLowerCase() : undefined;
  if (lifecycle === "temporary" && !durationSeconds) durationSeconds = DEFAULT_TEMPORARY_SECONDS;
  if ((lifecycle === "persistent" || lifecycle === "live" || lifecycle === "pinned") && action !== "set_duration") {
    durationSeconds = undefined;
  }
  const pin = body.pin === true || body.pinned === true || lifecycle === "pinned";
  const blocks = body.blocks ?? body.components;

  switch (action) {
    case "show_view":
      if (typeof body.view !== "string") return "view is required for show_view";
      return { action, source, view: body.view, durationSeconds, pin, priority };
    case "show_content":
      if (typeof body.view === "string" && body.view && blocks === undefined) {
        return { action: "show_view", source, view: body.view, durationSeconds, pin, priority };
      }
      return { action, source, title: body.title, subtitle: body.subtitle, layout: body.layout, blocks, durationSeconds, pin, priority };
    case "update_content":
      return {
        action,
        source,
        title: body.title,
        subtitle: body.subtitle,
        layout: body.layout,
        blocks: body.replace_components ?? blocks,
        appendBlocks: body.append_blocks ?? body.appendBlocks ?? body.add_components,
        removeBlocks: body.remove_components ?? body.remove,
      };
    case "pin":
      return { action, source, pinned: rawAction === "unpin" ? false : body.pinned !== false };
    case "clear_display":
      return { action, source };
    case "set_duration":
      if (durationSeconds === undefined) return "duration_seconds is required for set_duration (0 or null = keep it up)";
      return { action, source, durationSeconds };
    case "show_notification":
      if (typeof body.title !== "string" || !body.title.trim()) return "title is required for show_notification";
      return {
        action,
        source,
        title: body.title,
        body: typeof body.body === "string" ? body.body : typeof body.text === "string" ? body.text : undefined,
        level: typeof body.level === "string" ? body.level : undefined,
        durationSeconds,
        key: typeof body.key === "string" ? body.key : undefined,
      };
    default:
      return { action: "dismiss_notifications", source };
  }
}

export function registerDisplayRoutes(app: Express, config: Config): DisplayManager {
  manager = new DisplayManager(config);
  const m = manager;
  m.init()
    .then(() => startDisplayWatcher(m, config))
    .catch((e) => console.error("display: init failed:", e));

  app.get("/display/state", async (_req, res) => {
    try {
      res.json({ display: await m.current(), description: m.describe() });
    } catch (e) {
      console.error("display: failed to render state:", e);
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get("/display/catalog", (_req, res) => {
    res.json(m.catalog());
  });

  app.get("/display/stream", (req, res) => {
    req.socket.setTimeout(0);
    m.subscribe(res);
  });

  app.post("/display/command", async (req, res) => {
    const parsed = parseCommand((req.body ?? {}) as Record<string, unknown>);
    if (typeof parsed === "string") return res.status(400).json({ error: parsed });
    try {
      const { outcome, display } = await m.command(parsed);
      res.status(outcome.ok ? 200 : 422).json({ ...outcome, description: m.describe(), display });
    } catch (e) {
      console.error("display: command failed:", e);
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  return m;
}
