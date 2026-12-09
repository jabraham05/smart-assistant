import type { Config } from "../config.js";
import * as db from "../db.js";
import { DIGEST_ALLOWLIST, summarizeEvent } from "../activity.js";
import type { Block, ListItem, LiveSource, StatusItem, Tone } from "./schema.js";
import type { DataSources } from "./views.js";

// Live sources: data a display component can be bound to (`source:
// "gpu.temperature"`). The display manager resolves every bound component
// on each render and keeps re-rendering while one is on screen, so Amy can
// compose a screen once ("show my PC's status, add GPU temperature") and it
// stays current - the "live" lifecycle - without her having to re-send it.

export interface GpuSample {
  at: number;
  name: string;
  utilization: number | null;
  temperature: number | null;
  vramUsedGb: number | null;
  vramTotalGb: number | null;
  powerW: number | null;
  powerLimitW: number | null;
}

const GPU_SAMPLE_MS = 10_000;
// 10 minutes of history at one sample per 10 s.
const GPU_HISTORY = 60;

// Samples the gpu-metrics sidecar continuously (cheap: one nvidia-smi
// query every 10 s) so a history chart has data the moment it's shown.
export class GpuMonitor {
  readonly history: GpuSample[] = [];
  private failures = 0;

  constructor(private readonly config: Config) {}

  start(): void {
    const tick = () => this.sample().catch(() => undefined);
    tick();
    setInterval(tick, GPU_SAMPLE_MS).unref();
  }

  latest(): GpuSample | undefined {
    const last = this.history[this.history.length - 1];
    // Stale after a few missed samples - better "–" than a frozen number.
    return last && Date.now() - last.at < GPU_SAMPLE_MS * 4 ? last : undefined;
  }

  private async sample(): Promise<void> {
    try {
      const res = await fetch(this.config.gpuMetricsUrl, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`gpu-metrics returned ${res.status}`);
      const data = (await res.json()) as {
        gpus?: Array<{
          name: string;
          utilization: number | null;
          temperature: number | null;
          memoryUsedMiB: number | null;
          memoryTotalMiB: number | null;
          powerW: number | null;
          powerLimitW: number | null;
        }>;
      };
      const g = data.gpus?.[0];
      if (!g) return;
      this.failures = 0;
      this.history.push({
        at: Date.now(),
        name: g.name,
        utilization: g.utilization,
        temperature: g.temperature,
        vramUsedGb: g.memoryUsedMiB === null ? null : g.memoryUsedMiB / 1024,
        vramTotalGb: g.memoryTotalMiB === null ? null : g.memoryTotalMiB / 1024,
        powerW: g.powerW,
        powerLimitW: g.powerLimitW,
      });
      if (this.history.length > GPU_HISTORY) this.history.splice(0, this.history.length - GPU_HISTORY);
    } catch (e) {
      // Log once per outage, not every 10 s.
      if (this.failures++ === 0) console.error("display: gpu-metrics unavailable:", e instanceof Error ? e.message : e);
    }
  }
}

type Resolved =
  | { kind: "scalar"; label: string; value: string; unit?: string; detail?: string; tone: Tone; percent?: number }
  | { kind: "series"; label: string; labels: string[]; series: { name: string; values: number[] }[]; unit?: string; max?: number }
  | { kind: "items"; label: string; items: StatusItem[] | ListItem[]; status: boolean }
  | { kind: "table"; label: string; columns: string[]; rows: string[][] };

export interface SourceContext {
  config: Config;
  sources: DataSources;
  gpu: GpuMonitor;
  now: Date;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

function heatTone(value: number, warn: number, bad: number): Tone {
  return value >= bad ? "bad" : value >= warn ? "warning" : "good";
}

async function settle<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch {
    return undefined;
  }
}

function relativeAge(iso: string, now: Date): string {
  const mins = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

function gpuSeries(ctx: SourceContext, pick: (s: GpuSample) => number | null): { labels: string[]; values: number[] } {
  const samples = ctx.gpu.history.filter((s) => pick(s) !== null);
  return {
    labels: samples.map((s) =>
      new Date(s.at).toLocaleTimeString("en-US", { timeZone: ctx.config.displayTimeZone, hour: "numeric", minute: "2-digit" }),
    ),
    values: samples.map((s) => round1(pick(s)!)),
  };
}

async function resolve(source: LiveSource, ctx: SourceContext): Promise<Resolved | undefined> {
  const g = ctx.gpu.latest();
  switch (source) {
    case "gpu.utilization":
      if (!g || g.utilization === null) return undefined;
      return { kind: "scalar", label: "GPU", value: String(Math.round(g.utilization)), unit: "%", tone: "accent", percent: g.utilization, detail: g.name.replace(/^NVIDIA (GeForce )?/, "") };
    case "gpu.temperature":
      if (!g || g.temperature === null) return undefined;
      return { kind: "scalar", label: "GPU temp", value: String(Math.round(g.temperature)), unit: "°C", tone: heatTone(g.temperature, 80, 88), percent: g.temperature };
    case "gpu.vram":
      if (!g || g.vramUsedGb === null || g.vramTotalGb === null) return undefined;
      return {
        kind: "scalar",
        label: "VRAM",
        value: `${round1(g.vramUsedGb)} / ${Math.round(g.vramTotalGb)}`,
        unit: "GB",
        tone: heatTone((g.vramUsedGb / g.vramTotalGb) * 100, 85, 95) === "good" ? "accent" : heatTone((g.vramUsedGb / g.vramTotalGb) * 100, 85, 95),
        percent: (g.vramUsedGb / g.vramTotalGb) * 100,
      };
    case "gpu.power":
      if (!g || g.powerW === null) return undefined;
      return {
        kind: "scalar",
        label: "GPU power",
        value: String(Math.round(g.powerW)),
        unit: "W",
        detail: g.powerLimitW ? `of ${Math.round(g.powerLimitW)} W` : undefined,
        tone: "neutral",
        percent: g.powerLimitW ? (g.powerW / g.powerLimitW) * 100 : undefined,
      };
    case "gpu.utilization_history": {
      const s = gpuSeries(ctx, (x) => x.utilization);
      return { kind: "series", label: "GPU utilisation", labels: s.labels, series: [{ name: "GPU", values: s.values }], unit: "%", max: 100 };
    }
    case "gpu.temperature_history": {
      const s = gpuSeries(ctx, (x) => x.temperature);
      return { kind: "series", label: "GPU temperature", labels: s.labels, series: [{ name: "Temp", values: s.values }], unit: "°C" };
    }
    case "gpu.vram_history": {
      const s = gpuSeries(ctx, (x) => x.vramUsedGb);
      return { kind: "series", label: "VRAM used", labels: s.labels, series: [{ name: "VRAM", values: s.values }], unit: "GB", max: g?.vramTotalGb ? Math.round(g.vramTotalGb) : undefined };
    }
    case "ollama.models":
    case "ollama.vram": {
      const ps = await settle(ctx.sources.ollama());
      if (!ps) return undefined;
      const models = ps.models ?? [];
      if (source === "ollama.vram") {
        const vram = models.reduce((sum, m) => sum + (m.size_vram ?? 0), 0) / 1024 ** 3;
        return { kind: "scalar", label: "Ollama VRAM", value: String(round1(vram)), unit: "GB", detail: `${models.length} model${models.length === 1 ? "" : "s"} loaded`, tone: "accent" };
      }
      return {
        kind: "table",
        label: "Ollama models",
        columns: ["Model", "Size", "In VRAM"],
        rows: models.map((m) => [m.name, `${round1(m.size / 1024 ** 3)} GB`, `${Math.round((m.size_vram / Math.max(m.size, 1)) * 100)}%`]),
      };
    }
    case "services":
    case "services.up": {
      const health = await settle(ctx.sources.health());
      if (!health) return undefined;
      if (source === "services") return { kind: "items", label: "Services", items: health, status: true };
      const down = health.filter((h) => h.state === "down");
      return {
        kind: "scalar",
        label: "Services",
        value: `${health.length - down.length}/${health.length}`,
        detail: down.length ? `${down.map((d) => d.name).join(", ")} down` : "all up",
        tone: down.length ? "bad" : "good",
      };
    }
    case "work.active":
    case "work.coding":
    case "work.research":
    case "research.queue": {
      const work = await settle(ctx.sources.work());
      if (!work) return undefined;
      if (source === "work.active") {
        const n = work.coding.length + work.research.length;
        return { kind: "scalar", label: "Active work", value: String(n), detail: `${work.coding.length} coding · ${work.research.length} research`, tone: n ? "accent" : "neutral" };
      }
      if (source === "research.queue") {
        return { kind: "scalar", label: "Research queue", value: String(work.researchQueued), tone: "neutral" };
      }
      if (source === "work.coding") {
        return {
          kind: "items",
          label: "Coding",
          status: false,
          items: work.coding.map((c) => ({
            text: c.description,
            detail: `${c.latestStatus ?? "running"} · attempt ${c.attemptCount} · ${relativeAge(c.startedAt, ctx.now)}`,
            state: "ok" as const,
          })),
        };
      }
      return {
        kind: "items",
        label: "Research",
        status: false,
        items: work.research.map((r) => ({ text: r.topic, detail: `started ${relativeAge(r.startedAt, ctx.now)}`, state: "ok" as const })),
      };
    }
    case "learning_mode": {
      const lm = await settle(db.getLearningModeState(ctx.config));
      if (!lm) return undefined;
      return { kind: "scalar", label: "Learning mode", value: lm.enabled ? "On" : "Off", detail: lm.enabled && lm.focus ? lm.focus : undefined, tone: lm.enabled ? "good" : "neutral" };
    }
    case "goals": {
      const goals = await settle(db.listGoals(ctx.config, "active"));
      if (!goals) return undefined;
      return { kind: "items", label: "Goals", status: false, items: goals.slice(0, 10).map((g2) => ({ text: g2.title })) };
    }
    case "tasks": {
      const tasks = await settle(db.listTaskContexts(ctx.config, "open"));
      if (!tasks) return undefined;
      return { kind: "items", label: "Open tasks", status: false, items: tasks.slice(0, 10).map((t) => ({ text: t.objective, detail: t.next_action ?? undefined, state: "warn" as const })) };
    }
    case "activity.recent": {
      const events = await settle(db.listDigestEvents(ctx.config, DIGEST_ALLOWLIST, 8));
      if (!events) return undefined;
      return { kind: "items", label: "Recently", status: false, items: events.map((e) => ({ text: summarizeEvent(e), detail: relativeAge(e.occurred_at, ctx.now) })) };
    }
  }
}

// Fills every live-bound component. A source that's unavailable leaves the
// component showing its placeholder ("–" / empty) rather than failing the
// render; a component whose type can't show that source's data is left as is.
export async function resolveLiveBlocks(blocks: Block[], ctx: SourceContext): Promise<Block[]> {
  if (!blocks.some((b) => b.source)) return blocks;
  const cache = new Map<LiveSource, Promise<Resolved | undefined>>();
  const get = (s: LiveSource) => {
    if (!cache.has(s)) cache.set(s, resolve(s, ctx).catch(() => undefined));
    return cache.get(s)!;
  };

  return Promise.all(
    blocks.map(async (b): Promise<Block> => {
      if (!b.source) return b;
      const r = await get(b.source);
      if (!r) {
        if (b.type === "metric") return { ...b, label: b.label || b.source, value: "–", detail: b.detail ?? "unavailable" };
        return b;
      }
      switch (b.type) {
        case "metric":
          if (r.kind === "scalar") return { ...b, label: b.label || r.label, value: r.value, unit: r.unit, detail: b.detail ?? r.detail, tone: b.tone === "neutral" ? r.tone : b.tone };
          if (r.kind === "items" || r.kind === "table") {
            const n = r.kind === "items" ? r.items.length : r.rows.length;
            return { ...b, label: b.label || r.label, value: String(n) };
          }
          if (r.kind === "series") {
            const last = r.series[0]?.values.at(-1);
            return { ...b, label: b.label || r.label, value: last === undefined ? "–" : String(last), unit: r.unit };
          }
          return b;
        case "progress":
          if (r.kind === "scalar" && r.percent !== undefined) {
            return { ...b, label: b.label || r.label, value: Math.max(0, Math.min(100, Math.round(r.percent))), detail: b.detail ?? `${r.value}${r.unit ? ` ${r.unit}` : ""}` };
          }
          return b;
        case "chart":
          if (r.kind === "series") return { ...b, title: b.title ?? r.label, chart: "line", labels: r.labels, series: r.series, unit: b.unit ?? r.unit, max: b.max ?? r.max };
          return b;
        case "status":
          if (r.kind === "items") {
            return {
              ...b,
              title: b.title ?? r.label,
              items: (r.items as Array<StatusItem | ListItem>).map((i) => ("name" in i ? i : { name: i.text, state: i.state ?? "idle", detail: i.detail })),
            };
          }
          return b;
        case "list":
          if (r.kind === "items") {
            return {
              ...b,
              title: b.title ?? r.label,
              items: (r.items as Array<StatusItem | ListItem>).map((i) => ("name" in i ? { text: i.name, detail: i.detail, state: i.state } : i)),
            };
          }
          return b;
        case "table":
          if (r.kind === "table") return { ...b, title: b.title ?? r.label, columns: r.columns, rows: r.rows };
          return b;
        default:
          return b;
      }
    }),
  );
}
