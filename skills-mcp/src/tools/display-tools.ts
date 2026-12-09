import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { errorResult, textResult } from "../types.js";

// Amy's Display (docs/amy-display.md) - the ambient screen in the user's
// room (Raspberry Pi kiosk) that only Amy drives. Six small tools rather
// than one multi-action tool: a small local model picks the right one more
// reliably by name than it fills an `action` enum correctly. All of them
// talk to event-bus's display manager directly (always-on internal infra,
// same tier as learning_mode_control), which validates and coerces every
// component server-side - the schemas below are deliberately flat and
// forgiving, the real validation lives in event-bus's display/schema.ts.

const VIEWS = ["home", "system", "activity", "agenda", "projects"] as const;

const SOURCES = [
  "gpu.utilization",
  "gpu.temperature",
  "gpu.vram",
  "gpu.power",
  "gpu.utilization_history",
  "gpu.temperature_history",
  "gpu.vram_history",
  "ollama.models",
  "ollama.vram",
  "services",
  "services.up",
  "work.active",
  "work.coding",
  "work.research",
  "research.queue",
  "learning_mode",
  "goals",
  "tasks",
  "activity.recent",
] as const;

const COMPONENT = z
  .object({
    type: z
      .enum(["metric", "text", "list", "table", "progress", "chart", "code", "status", "image", "diagram", "widget"])
      .describe(
        "metric: a card with one big value {label, value, unit?, detail?, tone?}. " +
          "text: heading + paragraph {title?, text}. " +
          "list: bullets {title?, items: [string or {text, detail?, state?}]}. " +
          "table: {title?, columns: [..], rows: [[..], ..]}. " +
          "progress: a bar {label, value 0-100, detail?}. " +
          "chart: {title?, chart: 'bar'|'line', labels: [..], values: [numbers]} (or series: [{name, values}]). " +
          "code: code, logs or terminal output {title?, language?, code}. " +
          "status: health lights {title?, items: [{name, state: ok|warn|down|idle, detail?}]}. " +
          "image: {url (https), caption?}. " +
          "diagram: architecture/workflow diagram {title?, mermaid: 'flowchart LR ...'} or {title?, nodes: [{id, label}], edges: [{from, to, label?}]}. " +
          "widget: a self-updating widget {widget: clock|weather|calendar|now_playing}.",
      ),
    source: z
      .enum(SOURCES)
      .optional()
      .describe(
        "Bind this component to LIVE data instead of a fixed value - it then keeps updating on screen by itself, no value needed. " +
          "gpu.utilization / gpu.temperature / gpu.vram / gpu.power (metric or progress), " +
          "gpu.utilization_history / gpu.temperature_history / gpu.vram_history (chart, last 10 min), " +
          "ollama.models (table), ollama.vram (metric), services (status), services.up (metric), " +
          "work.active / research.queue / learning_mode (metric), work.coding / work.research / goals / tasks / activity.recent (list).",
      ),
    title: z.string().optional(),
    label: z.string().optional(),
    value: z.union([z.string(), z.number()]).optional(),
    unit: z.string().optional(),
    detail: z.string().optional(),
    text: z.string().optional(),
    items: z.array(z.any()).optional(),
    columns: z.array(z.string()).optional(),
    rows: z.array(z.any()).optional(),
    labels: z.array(z.string()).optional(),
    values: z.array(z.number()).optional(),
    series: z.array(z.any()).optional(),
    chart: z.enum(["bar", "line"]).optional(),
    code: z.string().optional(),
    language: z.string().optional(),
    url: z.string().optional(),
    caption: z.string().optional(),
    mermaid: z.string().optional(),
    nodes: z.array(z.any()).optional(),
    edges: z.array(z.any()).optional(),
    widget: z.enum(["clock", "weather", "calendar", "now_playing"]).optional(),
    tone: z.enum(["neutral", "good", "warning", "bad", "accent"]).optional(),
    span: z
      .number()
      .int()
      .min(1)
      .max(4)
      .optional()
      .describe("Width on a 4-column grid: 1 = quarter (metric default), 2 = half (most others), 4 = full width (tables, code, diagrams)."),
  })
  .passthrough();

interface CommandResponse {
  ok?: boolean;
  message?: string;
  warnings?: string[];
  description?: string;
  error?: string;
}

async function sendCommand(config: Config, body: Record<string, unknown>) {
  const res = await fetch(`${config.eventBusUrl}/display/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, source: "user" }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => ({}))) as CommandResponse;
  if (!res.ok && !data.message) return errorResult(data.error ?? `display/command returned ${res.status}`);
  const lines = [data.message ?? "Done."];
  if (data.warnings?.length) lines.push(`Notes: ${data.warnings.join("; ")}.`);
  if (data.description && /Connected screens: 0\./.test(data.description)) {
    lines.push("No screen is connected to the display right now, so nothing is visible until one connects.");
  }
  return data.ok ? textResult(lines.join(" ")) : errorResult(lines.join(" "));
}

function guarded(name: string, fn: () => Promise<ReturnType<typeof textResult>>) {
  return fn().catch((e) => errorResult(`${name} failed: ${e instanceof Error ? e.message : String(e)}`));
}

export function registerDisplayTools(server: McpServer, config: Config): void {
  server.registerTool(
    "display_show",
    {
      title: "Show something on Amy's display",
      description:
        "Put something on your ambient display - the screen in the user's room (Raspberry Pi) that only you drive. " +
        "Use whenever the user wants to see something 'on the screen/display/dashboard/mirror/Pi'. Either show a " +
        "ready-made live `view` (system = PC/GPU/VRAM/services monitor, activity = what you're working on, agenda = " +
        "the week's calendar, projects = goals and open tasks, home = the ambient home screen), OR compose a new " +
        "screen from `components` (fetch any data you need with your other tools first, then lay it out: a title, " +
        "a few metric cards, a list, a chart, a diagram...). Bind components to a live `source` for anything that " +
        "should stay current (e.g. GPU temperature) - they update on screen by themselves. This replaces whatever " +
        "is showing. lifecycle: persistent (default - stays until replaced), temporary (shows for duration_seconds, " +
        "default 5 min, then the previous screen returns), pinned (stays until the user asks to change it - use " +
        "when they say 'keep this up', 'leave it there while I work').",
      inputSchema: {
        view: z.enum(VIEWS).optional().describe("A ready-made live view. Omit when composing your own components."),
        title: z.string().optional().describe("Screen heading for composed content, e.g. 'PC System Monitor'."),
        subtitle: z.string().optional().describe("A short line under the heading."),
        layout: z
          .enum(["grid", "focus", "columns"])
          .optional()
          .describe("grid (default: components flow in a 4-column grid by span), focus (one big centered component), columns (equal side-by-side columns - comparisons)."),
        components: z.array(COMPONENT).optional().describe("The components to show, in reading order (up to 12). Required unless `view` is given."),
        lifecycle: z.enum(["persistent", "temporary", "pinned"]).optional().describe("Default persistent."),
        duration_seconds: z.number().int().min(5).max(86400).optional().describe("For temporary: how long to show it."),
      },
    },
    (args) =>
      guarded("display_show", async () => {
        if (!args.view && !args.components?.length) return errorResult("display_show needs a view or at least one component.");
        const lifecycle = args.lifecycle ?? (args.duration_seconds ? "temporary" : "persistent");
        return sendCommand(config, { action: args.view ? "show_view" : "show_content", ...args, lifecycle });
      }),
  );

  server.registerTool(
    "display_update",
    {
      title: "Update what's on Amy's display",
      description:
        "Change the screen you composed that's showing right now, without starting over - e.g. 'add GPU temperature and " +
        "VRAM usage', 'remove the services card', 'rename it'. add_components appends (bind them to a live `source` to " +
        "keep them current), remove takes the titles/labels of components to drop, replace_components swaps the whole " +
        "set. Works on ready-made views too (the system view becomes an editable copy that stays live), and anything " +
        "already on screen isn't added twice - the result says what's on screen. To show something unrelated, use " +
        "display_show instead.",
      inputSchema: {
        add_components: z.array(COMPONENT).optional().describe("Components to add after the existing ones."),
        remove: z.array(z.string()).optional().describe("Titles or labels of components to remove, e.g. ['Services']."),
        replace_components: z.array(COMPONENT).optional().describe("Replace every component with these."),
        title: z.string().optional(),
        subtitle: z.string().optional(),
        layout: z.enum(["grid", "focus", "columns"]).optional(),
      },
    },
    (args) => guarded("display_update", () => sendCommand(config, { action: "update_content", ...args })),
  );

  server.registerTool(
    "display_clear",
    {
      title: "Clear Amy's display",
      description: "Return the display to the ambient home screen (clock, weather, what's coming up) and dismiss notifications. Use for 'clear the screen', 'take that down', 'back to normal'.",
      inputSchema: {},
    },
    () => guarded("display_clear", () => sendCommand(config, { action: "clear_display" })),
  );

  server.registerTool(
    "display_pin",
    {
      title: "Pin what's on Amy's display",
      description:
        "Pin the current screen so it stays up until the user asks to change it - nothing automatic (task updates, " +
        "results, even alerts) will replace it. Use for 'keep this up', 'leave it on while I work', 'don't change it'. " +
        "pinned=false unpins ('you can change it again').",
      inputSchema: {
        pinned: z.boolean().optional().describe("Default true. false to unpin."),
      },
    },
    (args) => guarded("display_pin", () => sendCommand(config, { action: "pin", pinned: args.pinned !== false })),
  );

  server.registerTool(
    "display_status",
    {
      title: "What's on Amy's display",
      description: "Check what the display is showing right now (which view or components, whether it's pinned, temporary or live, any notifications, and whether a screen is connected).",
      inputSchema: {},
    },
    () =>
      guarded("display_status", async () => {
        const res = await fetch(`${config.eventBusUrl}/display/state`, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) return errorResult(`display/state returned ${res.status}`);
        const data = (await res.json()) as { description: string };
        return textResult(data.description);
      }),
  );

  server.registerTool(
    "display_notify",
    {
      title: "Show a notification on Amy's display",
      description:
        "Pop a short notification over whatever the display is showing, without replacing it - for something the user " +
        "should notice at a glance ('flash a reminder on the screen', 'let me know on the display when...').",
      inputSchema: {
        title: z.string().describe("The notification text."),
        body: z.string().optional().describe("Optional second line."),
        level: z.enum(["info", "success", "warning", "critical"]).optional().describe("Default info."),
        duration_seconds: z.number().int().min(5).max(600).optional().describe("Default 20 seconds."),
      },
    },
    (args) => guarded("display_notify", () => sendCommand(config, { action: "show_notification", ...args })),
  );
}
