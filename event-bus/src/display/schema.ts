// Amy's Display: the content model the ambient screen (Raspberry Pi kiosk,
// see docs/amy-display.md) renders. Amy composes scenes out of a small,
// fixed set of components rather than emitting raw HTML/JS - the components
// keep rendering reliable on a thin client, while free composition (any
// components, in any order, with width spans) still lets her lay out
// something new when asked for something unusual.
//
// Any data component can instead be BOUND to a live source (`source:
// "gpu.temperature"`): the display manager fills its value on every render
// and keeps refreshing it while it's on screen - the "live" lifecycle. See
// sources.ts.
//
// Normalization is deliberately lenient: the caller is a small local model
// (qwen3) filling a flat tool schema, so a near-miss (a number sent as a
// string, a list of plain strings instead of objects, an unknown field,
// "components" instead of "blocks") is coerced and reported as a warning
// rather than rejecting the whole scene. Only a scene with zero renderable
// components is a hard error.

export const BLOCK_TYPES = [
  "metric",
  "text",
  "list",
  "table",
  "progress",
  "chart",
  "code",
  "status",
  "image",
  "diagram",
  "widget",
] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

export const LIVE_WIDGETS = ["clock", "weather", "calendar", "now_playing"] as const;
export type LiveWidget = (typeof LIVE_WIDGETS)[number];

// Live data a component can be bound to - resolved by sources.ts.
export const LIVE_SOURCES = [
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
export type LiveSource = (typeof LIVE_SOURCES)[number];

export const TONES = ["neutral", "good", "warning", "bad", "accent"] as const;
export type Tone = (typeof TONES)[number];

export const STATUS_STATES = ["ok", "warn", "down", "idle"] as const;
export type StatusState = (typeof STATUS_STATES)[number];

export const LAYOUTS = ["grid", "focus", "columns"] as const;
export type Layout = (typeof LAYOUTS)[number];

interface BlockBase {
  // Width hint in a 4-column grid: 1 = quarter, 2 = half, 4 = full row.
  // The renderer collapses to fewer columns on a small/portrait screen.
  span: 1 | 2 | 3 | 4;
  source?: LiveSource;
}

export interface MetricBlock extends BlockBase {
  type: "metric";
  label: string;
  value: string;
  unit?: string;
  detail?: string;
  tone: Tone;
}
export interface TextBlock extends BlockBase {
  type: "text";
  title?: string;
  text: string;
}
export interface ListItem {
  text: string;
  detail?: string;
  state?: StatusState;
}
export interface ListBlock extends BlockBase {
  type: "list";
  title?: string;
  items: ListItem[];
  ordered: boolean;
}
export interface TableBlock extends BlockBase {
  type: "table";
  title?: string;
  columns: string[];
  rows: string[][];
}
export interface ProgressBlock extends BlockBase {
  type: "progress";
  label: string;
  value: number; // 0-100
  detail?: string;
  tone: Tone;
}
export interface ChartSeries {
  name: string;
  values: number[];
}
export interface ChartBlock extends BlockBase {
  type: "chart";
  title?: string;
  chart: "bar" | "line";
  labels: string[];
  series: ChartSeries[];
  unit?: string;
  // Fixed y-axis ceiling (e.g. 100 for a percentage) - otherwise auto.
  max?: number;
}
export interface CodeBlock extends BlockBase {
  type: "code";
  title?: string;
  language?: string;
  code: string;
}
export interface StatusItem {
  name: string;
  state: StatusState;
  detail?: string;
}
export interface StatusBlock extends BlockBase {
  type: "status";
  title?: string;
  items: StatusItem[];
}
export interface ImageBlock extends BlockBase {
  type: "image";
  url: string;
  caption?: string;
}
export interface DiagramBlock extends BlockBase {
  type: "diagram";
  title?: string;
  // Always Mermaid by the time it's stored - nodes/edges input is
  // converted server-side, and directives that could change Mermaid's
  // security config or attach click handlers are stripped (the renderer
  // also runs Mermaid with securityLevel "strict").
  mermaid: string;
}
export interface WidgetBlock extends BlockBase {
  type: "widget";
  widget: LiveWidget;
  // Filled server-side by the display manager (see views.ts) before every
  // broadcast, so the renderer never has to reach any data source itself.
  data?: unknown;
}

export type Block =
  | MetricBlock
  | TextBlock
  | ListBlock
  | TableBlock
  | ProgressBlock
  | ChartBlock
  | CodeBlock
  | StatusBlock
  | ImageBlock
  | DiagramBlock
  | WidgetBlock;

export interface SceneContent {
  title?: string;
  subtitle?: string;
  layout: Layout;
  blocks: Block[];
}

// Hard caps - a scene has to fit one ambient screen readably, and the
// state is persisted/broadcast whole on every change.
export const LIMITS = {
  blocks: 12,
  title: 80,
  label: 60,
  text: 1200,
  listItems: 12,
  tableColumns: 6,
  tableRows: 15,
  cell: 80,
  chartPoints: 60,
  chartSeries: 4,
  code: 2500,
  statusItems: 12,
  diagram: 3000,
  diagramNodes: 30,
} as const;

export class SceneValidationError extends Error {}

type Raw = Record<string, unknown>;

function isObj(v: unknown): v is Raw {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "").trim();
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function num(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(/[,%\s]/g, "")) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v.toLowerCase())
    ? (v.toLowerCase() as T)
    : fallback;
}

// Small models sometimes send a JSON-encoded string where an array/object
// was expected - accept that rather than dropping the content.
function maybeParse(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!(t.startsWith("[") || t.startsWith("{"))) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

function arr(v: unknown): unknown[] {
  const parsed = maybeParse(v);
  return Array.isArray(parsed) ? parsed : [];
}

function span(v: unknown, fallback: BlockBase["span"]): BlockBase["span"] {
  const n = num(v);
  if (n === undefined) return fallback;
  if (n >= 4) return 4;
  if (n >= 3) return 3;
  if (n >= 2) return 2;
  return 1;
}

function liveSource(v: unknown, index: number, warnings: string[]): LiveSource | undefined {
  if (typeof v !== "string" || !v.trim()) return undefined;
  const key = v.trim().toLowerCase().replace(/\s+/g, "_");
  if ((LIVE_SOURCES as readonly string[]).includes(key)) return key as LiveSource;
  warnings.push(`block ${index}: unknown live source "${v}" ignored`);
  return undefined;
}

export function normalizeState(v: unknown): StatusState {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  if (["ok", "up", "healthy", "online", "done", "complete", "completed", "running", "active", "green"].includes(s)) return "ok";
  if (["warn", "warning", "degraded", "slow", "pending", "yellow", "attention"].includes(s)) return "warn";
  if (["down", "offline", "error", "failed", "fail", "red", "critical"].includes(s)) return "down";
  return "idle";
}

function listItems(raw: unknown): ListItem[] {
  return arr(raw)
    .slice(0, LIMITS.listItems)
    .map((item): ListItem | undefined => {
      if (isObj(item)) {
        const text = str(item.text ?? item.title ?? item.name ?? item.label, LIMITS.cell * 2);
        if (!text) return undefined;
        return {
          text,
          detail: str(item.detail ?? item.description ?? item.meta, LIMITS.cell),
          state: item.state ?? item.status ? normalizeState(item.state ?? item.status) : undefined,
        };
      }
      const text = str(item, LIMITS.cell * 2);
      return text ? { text } : undefined;
    })
    .filter((i): i is ListItem => i !== undefined);
}

// Mermaid is the diagram language the model knows best; nodes/edges is the
// simpler structured alternative. Either way the stored form is Mermaid.
const MERMAID_FORBIDDEN = /^\s*(click\s|%%\{|callback\s|href\s)|<script|javascript:/i;

function safeId(raw: string, i: number): string {
  const id = raw.replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(id) ? id : `n${i}_${id}`;
}

function mermaidLabel(s: string): string {
  return s.replace(/["<>]/g, "'").replace(/[\r\n]+/g, " ").slice(0, 60);
}

export function diagramToMermaid(b: Raw, warnings: string[], index: number): string | undefined {
  const text = typeof (b.mermaid ?? b.code ?? b.text) === "string" ? String(b.mermaid ?? b.code ?? b.text) : "";
  if (text.trim()) {
    const lines = text
      .replace(/^```(?:mermaid)?\s*/i, "")
      .replace(/```\s*$/, "")
      .split(/\r?\n/);
    const kept = lines.filter((l) => !MERMAID_FORBIDDEN.test(l));
    if (kept.length !== lines.length) warnings.push(`block ${index}: removed unsupported diagram directives`);
    const out = kept.join("\n").trim();
    return out ? out.slice(0, LIMITS.diagram) : undefined;
  }

  const nodes = arr(b.nodes).slice(0, LIMITS.diagramNodes);
  const edges = arr(b.edges);
  if (!nodes.length && !edges.length) return undefined;
  const ids = new Map<string, string>();
  const lines: string[] = [`flowchart ${oneOf(b.direction, ["lr", "td", "tb", "rl", "bt"] as const, "lr").toUpperCase()}`];
  const idFor = (raw: string) => {
    if (!ids.has(raw)) {
      const id = safeId(raw, ids.size);
      ids.set(raw, id);
    }
    return ids.get(raw)!;
  };
  nodes.forEach((n) => {
    const rawId = isObj(n) ? str(n.id ?? n.name ?? n.label, 40) : str(n, 40);
    if (!rawId) return;
    const label = isObj(n) ? str(n.label ?? n.name ?? n.id, 60) ?? rawId : rawId;
    lines.push(`  ${idFor(rawId)}["${mermaidLabel(label)}"]`);
  });
  edges.slice(0, LIMITS.diagramNodes * 2).forEach((e) => {
    if (!isObj(e)) return;
    const from = str(e.from ?? e.source, 40);
    const to = str(e.to ?? e.target, 40);
    if (!from || !to) return;
    const label = str(e.label, 40);
    lines.push(`  ${idFor(from)} -->${label ? `|"${mermaidLabel(label)}"|` : ""} ${idFor(to)}`);
  });
  return lines.length > 1 ? lines.join("\n") : undefined;
}

function normalizeBlock(raw: unknown, index: number, warnings: string[]): Block | undefined {
  const b = maybeParse(raw);
  if (!isObj(b)) {
    warnings.push(`block ${index}: not an object, dropped`);
    return undefined;
  }
  const type = typeof b.type === "string" ? b.type.toLowerCase() : "";
  const title = str(b.title ?? b.heading, LIMITS.title);
  let source = liveSource(b.source ?? b.live ?? b.bind, index, warnings);
  // A metric/progress with a label but no value and no source is almost
  // always a small model forgetting to bind it ({label: "VRAM Usage"} seen
  // live) - bind it from the label rather than drop it.
  if (!source && b.value === undefined && (type === "metric" || type === "stat" || type === "card" || type === "progress")) {
    source = sourceFromLabel(str(b.label ?? b.title ?? b.caption ?? b.name, LIMITS.label));
    if (source) warnings.push(`block ${index}: no value given - showing live ${source}`);
  }
  const bound = source ? { source } : {};

  switch (type) {
    case "metric":
    case "stat":
    case "card": {
      const label = str(b.label ?? b.title ?? b.caption ?? b.name, LIMITS.label) ?? (source ? "" : undefined);
      const value = str(b.value, LIMITS.label) ?? (source ? "–" : undefined);
      if (label === undefined || value === undefined) {
        warnings.push(`block ${index}: metric needs label and value (or a live source), dropped`);
        return undefined;
      }
      return {
        type: "metric",
        span: span(b.span, 1),
        label,
        value,
        unit: str(b.unit, 16),
        detail: str(b.detail ?? b.text ?? b.description, LIMITS.cell),
        tone: oneOf(b.tone, TONES, "neutral"),
        ...bound,
      };
    }
    case "text":
    case "markdown":
    case "note":
    case "heading": {
      const text = str(b.text ?? b.body ?? b.content ?? b.value ?? (type === "heading" ? b.title : undefined), LIMITS.text);
      if (!text) {
        warnings.push(`block ${index}: text block has no text, dropped`);
        return undefined;
      }
      return { type: "text", span: span(b.span, type === "heading" ? 4 : 2), title: type === "heading" ? undefined : title, text };
    }
    case "list":
    case "checklist": {
      const items = listItems(b.items ?? b.rows ?? b.values);
      if (!items.length && !source) {
        warnings.push(`block ${index}: list has no items, dropped`);
        return undefined;
      }
      return { type: "list", span: span(b.span, 2), title, items, ordered: b.ordered === true, ...bound };
    }
    case "table": {
      const rawRows = arr(b.rows);
      let columns = arr(b.columns)
        .map((c) => str(isObj(c) ? (c.label ?? c.name) : c, LIMITS.cell) ?? "")
        .slice(0, LIMITS.tableColumns);
      // Rows given as objects ({col: value}) - derive columns from keys.
      if (!columns.length && rawRows.length && isObj(rawRows[0])) {
        columns = Object.keys(rawRows[0]).slice(0, LIMITS.tableColumns);
      }
      const rows = rawRows.slice(0, LIMITS.tableRows).map((r) => {
        const cells = isObj(r) ? columns.map((c) => r[c]) : arr(r);
        return cells.slice(0, Math.max(columns.length, 1)).map((c) => str(c, LIMITS.cell) ?? "");
      });
      if (!rows.length && !source) {
        warnings.push(`block ${index}: table has no rows, dropped`);
        return undefined;
      }
      if (rawRows.length > LIMITS.tableRows) warnings.push(`block ${index}: table truncated to ${LIMITS.tableRows} rows`);
      return { type: "table", span: span(b.span, 4), title, columns, rows, ...bound };
    }
    case "progress": {
      const label = str(b.label ?? b.title ?? b.caption ?? b.name, LIMITS.label) ?? (source ? "" : undefined);
      let value = num(b.value ?? b.percent ?? b.progress) ?? (source ? 0 : undefined);
      if (label === undefined || value === undefined) {
        warnings.push(`block ${index}: progress needs label and value (or a live source), dropped`);
        return undefined;
      }
      // 0-1 fractions are common from models - treat as a ratio.
      if (value > 0 && value <= 1 && String(b.value ?? "").includes(".")) value *= 100;
      return {
        type: "progress",
        span: span(b.span, 2),
        label,
        value: Math.max(0, Math.min(100, Math.round(value))),
        detail: str(b.detail ?? b.text, LIMITS.cell),
        tone: oneOf(b.tone, TONES, "accent"),
        ...bound,
      };
    }
    case "chart":
    case "graph":
    case "bar":
    case "line": {
      const chart = type === "line" || b.chart === "line" || b.kind === "line" ? "line" : "bar";
      const labels = arr(b.labels).map((l) => str(l, 24) ?? "").slice(0, LIMITS.chartPoints);
      let series: ChartSeries[] = arr(b.series)
        .filter(isObj)
        .slice(0, LIMITS.chartSeries)
        .map((s, i) => ({
          name: str(s.name ?? s.label, LIMITS.label) ?? `Series ${i + 1}`,
          values: arr(s.values ?? s.data).map((v) => num(v) ?? 0).slice(0, LIMITS.chartPoints),
        }));
      if (!series.length && b.values !== undefined) {
        series = [{ name: str(b.label, LIMITS.label) ?? "", values: arr(b.values).map((v) => num(v) ?? 0).slice(0, LIMITS.chartPoints) }];
      }
      series = series.filter((s) => s.values.length > 0);
      if (!series.length && !source) {
        warnings.push(`block ${index}: chart has no values (and no live source), dropped`);
        return undefined;
      }
      const points = series.length ? Math.max(...series.map((s) => s.values.length)) : 0;
      while (labels.length < points) labels.push("");
      return {
        type: "chart",
        span: span(b.span, 2),
        title,
        chart: source ? "line" : chart,
        labels: labels.slice(0, points),
        series,
        unit: str(b.unit, 16),
        max: num(b.max),
        ...bound,
      };
    }
    case "code":
    case "log":
    case "logs":
    case "terminal": {
      const code = typeof (b.code ?? b.text ?? b.content) === "string" ? String(b.code ?? b.text ?? b.content) : "";
      if (!code.trim()) {
        warnings.push(`block ${index}: code block is empty, dropped`);
        return undefined;
      }
      return {
        type: "code",
        span: span(b.span, 4),
        title,
        language: str(b.language ?? b.lang, 20),
        code: code.length > LIMITS.code ? `${code.slice(0, LIMITS.code)}\n…` : code,
      };
    }
    case "status":
    case "health": {
      const items = arr(b.items ?? b.services)
        .slice(0, LIMITS.statusItems)
        .map((i): StatusItem | undefined => {
          if (!isObj(i)) {
            const name = str(i, LIMITS.label);
            return name ? { name, state: "idle" } : undefined;
          }
          const name = str(i.name ?? i.label ?? i.text, LIMITS.label);
          return name ? { name, state: normalizeState(i.state ?? i.status), detail: str(i.detail, LIMITS.cell) } : undefined;
        })
        .filter((i): i is StatusItem => i !== undefined);
      if (!items.length && !source) {
        warnings.push(`block ${index}: status block has no items, dropped`);
        return undefined;
      }
      return { type: "status", span: span(b.span, 2), title, items, ...bound };
    }
    case "image": {
      const url = str(b.url ?? b.src, 1000);
      if (!url || !/^https?:\/\//i.test(url)) {
        warnings.push(`block ${index}: image needs an http(s) url, dropped`);
        return undefined;
      }
      return { type: "image", span: span(b.span, 2), url, caption: str(b.caption ?? b.title, LIMITS.cell) };
    }
    case "diagram":
    case "mermaid":
    case "flowchart":
    case "architecture": {
      const mermaid = diagramToMermaid(b, warnings, index);
      if (!mermaid) {
        warnings.push(`block ${index}: diagram needs mermaid text or nodes/edges, dropped`);
        return undefined;
      }
      return { type: "diagram", span: span(b.span, 4), title, mermaid };
    }
    case "widget":
    case "clock":
    case "weather":
    case "calendar":
    case "now_playing":
    case "spotify": {
      const name = type === "widget" ? b.widget ?? b.name : type === "spotify" ? "now_playing" : type;
      const widget = oneOf(name, LIVE_WIDGETS, "clock");
      if (widget === "clock" && typeof name === "string" && name.toLowerCase() !== "clock") {
        warnings.push(`block ${index}: unknown widget "${name}", showing clock`);
      }
      return { type: "widget", span: span(b.span, widget === "calendar" ? 2 : 1), widget };
    }
    default:
      // A bare live source with no/unknown type - show it as a metric.
      if (source) {
        return { type: "metric", span: span(b.span, 1), label: str(b.label ?? b.title, LIMITS.label) ?? "", value: "–", tone: "neutral", source };
      }
      // Unknown type with some text in it - keep the content as text rather
      // than silently losing what Amy meant to show.
      if (typeof (b.text ?? b.value) === "string") {
        warnings.push(`block ${index}: unknown type "${type}", shown as text`);
        return { type: "text", span: span(b.span, 2), title, text: str(b.text ?? b.value, LIMITS.text)! };
      }
      warnings.push(`block ${index}: unknown type "${type}", dropped`);
      return undefined;
  }
}

const LABEL_SOURCES: [RegExp, LiveSource][] = [
  [/\bvram\b|video\s+memory|gpu\s+memory/i, "gpu.vram"],
  [/\b(?:gpu\s+)?temp(?:erature)?\b/i, "gpu.temperature"],
  [/\bgpu\s+power|\bpower\s+draw|\bwatt/i, "gpu.power"],
  [/\bgpu\b/i, "gpu.utilization"],
  [/\bservices?\b/i, "services.up"],
  [/\bresearch\s+queue\b/i, "research.queue"],
  [/\blearning\s+mode\b/i, "learning_mode"],
];

function sourceFromLabel(label: string | undefined): LiveSource | undefined {
  if (!label) return undefined;
  return LABEL_SOURCES.find(([re]) => re.test(label))?.[1];
}

export function normalizeBlocks(raw: unknown, warnings: string[]): Block[] {
  const list = arr(raw);
  if (list.length > LIMITS.blocks) warnings.push(`only the first ${LIMITS.blocks} components are shown`);
  return list
    .slice(0, LIMITS.blocks)
    .map((b, i) => normalizeBlock(b, i, warnings))
    .filter((b): b is Block => b !== undefined);
}

// Identifies a block for display_update's remove - by its title or label,
// case-insensitive, so Amy can say "remove the GPU temperature card".
export function blockName(b: Block): string {
  if ("title" in b && b.title) return b.title;
  if ("label" in b && b.label) return b.label;
  if (b.type === "widget") return b.widget;
  return b.source ?? b.type;
}

export function normalizeScene(input: {
  title?: unknown;
  subtitle?: unknown;
  layout?: unknown;
  blocks?: unknown;
}): { content: SceneContent; warnings: string[] } {
  const warnings: string[] = [];
  const blocks = normalizeBlocks(input.blocks, warnings);
  if (!blocks.length) {
    throw new SceneValidationError(
      `nothing to display - no valid components${warnings.length ? ` (${warnings.join("; ")})` : ""}`,
    );
  }
  return {
    content: {
      title: str(input.title, LIMITS.title),
      subtitle: str(input.subtitle, LIMITS.title * 2),
      layout: oneOf(input.layout, LAYOUTS, blocks.length === 1 ? "focus" : "grid"),
      blocks,
    },
    warnings,
  };
}
