import type { Config } from "../config.js";
import * as db from "../db.js";
import { DIGEST_ALLOWLIST, summarizeEvent } from "../activity.js";
import { getRunningWork, type RunningWork } from "../work-level.js";
import type { Block, SceneContent, WidgetBlock } from "./schema.js";
import type { ViewName } from "./state.js";

// Predefined views are built server-side from live data each time they're
// rendered (and re-rendered on manager.ts's refresh tick while showing),
// as the same block components Amy composes ad-hoc content from - one
// renderer, no per-view frontend code. Every source is fetched and caught
// independently: one integration being down blanks only its own block.

export interface DashboardData {
  weather: { temperature: number; condition: string; icon: string; highTemp: number; lowTemp: number } | null;
  calendar: Array<{ id: string; title: string; start: string; allDay: boolean; location?: string }>;
  spotify: {
    isPlaying: boolean;
    trackName: string | null;
    artistName: string | null;
    albumArt: string | null;
    deviceName: string | null;
    progressMs: number | null;
    durationMs: number | null;
  } | null;
}

export interface HealthResult {
  name: string;
  state: "ok" | "down";
  detail?: string;
}

const FETCH_TIMEOUT_MS = 4000;

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return (await res.json()) as T;
}

// Short cache so a scene with several widgets, or several SSE clients
// connecting at once, cost one upstream round-trip rather than many.
function cached<T>(ttlMs: number, load: () => Promise<T>): () => Promise<T> {
  let value: { at: number; data: Promise<T> } | undefined;
  return () => {
    if (!value || Date.now() - value.at > ttlMs) {
      const data = load();
      value = { at: Date.now(), data };
      data.catch(() => {
        value = undefined;
      });
    }
    return value.data;
  };
}

// The services the system view (and the offline alert in contextual.ts)
// watches. Any HTTP response at all counts as up - several services have
// no /health route, and a 404 from a live process is still a live process.
export function healthTargets(config: Config): Array<{ name: string; url: string }> {
  if (config.displayHealthTargets.length) return config.displayHealthTargets;
  return [
    { name: "Agent", url: "http://agent-service:3010/" },
    { name: "Skills", url: `${config.skillsMcpUrl}/` },
    { name: "Knowledge", url: `${config.knowledgeEngineUrl}/health` },
    { name: "Memory", url: "http://memory-engine:3007/" },
    { name: "Coding", url: "http://coding-orchestrator:3003/" },
    { name: "Graph", url: `${config.graphitiServiceUrl}/health` },
    { name: "Ollama", url: `${config.ollamaHost}/api/version` },
    { name: "n8n", url: "http://n8n:5678/healthz" },
  ];
}

export async function probeHealth(config: Config): Promise<HealthResult[]> {
  return Promise.all(
    healthTargets(config).map(async ({ name, url }): Promise<HealthResult> => {
      const started = Date.now();
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        await res.body?.cancel().catch(() => undefined);
        return { name, state: "ok", detail: `${Date.now() - started} ms` };
      } catch (e) {
        return { name, state: "down", detail: e instanceof Error && e.name === "TimeoutError" ? "timed out" : "unreachable" };
      }
    }),
  );
}

interface OllamaPs {
  models?: Array<{ name: string; size: number; size_vram: number; details?: { parameter_size?: string } }>;
}

function gb(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1);
}

export function createDataSources(config: Config) {
  const dashboard = cached<DashboardData>(30_000, () => getJson(`${config.skillsMcpUrl}/internal/dashboard-data`));
  const agenda = cached<{ configured: boolean; events: Array<{ id: string; summary?: string; start?: { dateTime?: string; date?: string }; location?: string }> }>(
    60_000,
    () => getJson(`${config.skillsMcpUrl}/internal/calendar-events?lookaheadHours=${24 * 7}`),
  );
  const health = cached(20_000, () => probeHealth(config));
  const ollama = cached<OllamaPs>(15_000, () => getJson(`${config.ollamaHost}/api/ps`));
  const work = cached<RunningWork>(15_000, () => getRunningWork(config));
  return { dashboard, agenda, health, ollama, work };
}
export type DataSources = ReturnType<typeof createDataSources>;

async function settle<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    console.error("display: data source failed:", e instanceof Error ? e.message : e);
    return undefined;
  }
}

function unavailable(title: string): Block {
  return { type: "text", span: 2, title, text: "Unavailable right now." };
}

function relativeAge(iso: string, now: Date): string {
  const mins = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

function workSummary(work: RunningWork | undefined): string {
  if (!work) return "";
  const parts: string[] = [];
  if (work.coding.length) parts.push(`${work.coding.length} coding task${work.coding.length > 1 ? "s" : ""}`);
  if (work.research.length) parts.push(`researching ${work.research.map((r) => `"${r.topic}"`).slice(0, 2).join(", ")}`);
  if (parts.length) return `Amy is working on ${parts.join(" · ")}`;
  if (work.researchQueued) return `${work.researchQueued} topic${work.researchQueued > 1 ? "s" : ""} queued for research`;
  return "";
}

// Fills every live widget block in a scene with current data, whatever
// scene it's in - Amy can drop a weather widget into custom content too.
export async function fillWidgets(blocks: Block[], sources: DataSources): Promise<Block[]> {
  if (!blocks.some((b) => b.type === "widget" && b.widget !== "clock")) return blocks;
  const data = await settle(sources.dashboard());
  return blocks.map((b): Block => {
    if (b.type !== "widget") return b;
    const filled: WidgetBlock = { ...b };
    if (b.widget === "weather") filled.data = data?.weather ?? null;
    if (b.widget === "calendar") filled.data = data?.calendar ?? [];
    if (b.widget === "now_playing") filled.data = data?.spotify ?? null;
    return filled;
  });
}

export async function buildView(view: ViewName, config: Config, sources: DataSources, now: Date): Promise<SceneContent> {
  switch (view) {
    case "home": {
      // Ambient home: time/date (clock widget), weather, what's coming up,
      // what's playing, plus a few quiet at-a-glance indicators. Amy's own
      // connection status is drawn client-side (only the screen knows it).
      const work = await settle(sources.work());
      const blocks: Block[] = [
        { type: "widget", span: 2, widget: "clock" },
        { type: "widget", span: 2, widget: "weather" },
        { type: "widget", span: 2, widget: "calendar" },
        { type: "widget", span: 2, widget: "now_playing" },
        { type: "metric", span: 1, label: "GPU", value: "–", tone: "neutral", source: "gpu.utilization" },
        { type: "metric", span: 1, label: "GPU temp", value: "–", tone: "neutral", source: "gpu.temperature" },
        { type: "metric", span: 1, label: "VRAM", value: "–", tone: "neutral", source: "gpu.vram" },
        { type: "metric", span: 1, label: "Services", value: "–", tone: "neutral", source: "services.up" },
      ];
      return { layout: "grid", subtitle: workSummary(work) || undefined, blocks: await fillWidgets(blocks, sources) };
    }

    case "system": {
      // All live-bound - resolved and refreshed by the manager (sources.ts).
      const blocks: Block[] = [
        { type: "metric", span: 1, label: "GPU", value: "–", tone: "neutral", source: "gpu.utilization" },
        { type: "metric", span: 1, label: "GPU temp", value: "–", tone: "neutral", source: "gpu.temperature" },
        { type: "metric", span: 1, label: "VRAM", value: "–", tone: "neutral", source: "gpu.vram" },
        { type: "metric", span: 1, label: "Services", value: "–", tone: "neutral", source: "services.up" },
        { type: "chart", span: 2, title: "GPU utilisation · last 10 min", chart: "line", labels: [], series: [], unit: "%", max: 100, source: "gpu.utilization_history" },
        { type: "table", span: 2, title: "Ollama", columns: [], rows: [], source: "ollama.models" },
      ];
      return { title: "System", layout: "grid", blocks };
    }

    case "activity": {
      const [work, learning, events] = await Promise.all([
        settle(sources.work()),
        settle(db.getLearningModeState(config)),
        settle(db.listDigestEvents(config, DIGEST_ALLOWLIST, 6)),
      ]);
      const blocks: Block[] = [];
      if (work) {
        blocks.push({ type: "metric", span: 1, label: "Coding tasks", value: String(work.coding.length), tone: work.coding.length ? "accent" : "neutral" });
        blocks.push({ type: "metric", span: 1, label: "Researching", value: String(work.research.length), tone: work.research.length ? "accent" : "neutral" });
        blocks.push({ type: "metric", span: 1, label: "Research queue", value: String(work.researchQueued), tone: "neutral" });
      }
      blocks.push({
        type: "metric",
        span: 1,
        label: "Learning mode",
        value: learning ? (learning.enabled ? "On" : "Off") : "–",
        detail: learning?.enabled && learning.focus ? learning.focus : undefined,
        tone: learning?.enabled ? "good" : "neutral",
      });
      if (work?.coding.length) {
        blocks.push({
          type: "list",
          span: 2,
          title: "Coding",
          ordered: false,
          items: work.coding.map((c) => ({
            text: c.description,
            detail: `${c.latestStatus ?? "running"} · attempt ${c.attemptCount} · started ${relativeAge(c.startedAt, now)}`,
            state: "ok" as const,
          })),
        });
      }
      if (work?.research.length) {
        blocks.push({
          type: "list",
          span: 2,
          title: "Research",
          ordered: false,
          items: work.research.map((r) => ({ text: r.topic, detail: `started ${relativeAge(r.startedAt, now)}`, state: "ok" as const })),
        });
      }
      if (work && !work.coding.length && !work.research.length) {
        blocks.push({ type: "text", span: 2, title: "Right now", text: "Nothing running - Amy is idle." });
      }
      if (events?.length) {
        blocks.push({
          type: "list",
          span: 4,
          title: "Recently",
          ordered: false,
          items: events.map((e) => ({ text: summarizeEvent(e), detail: relativeAge(e.occurred_at, now) })),
        });
      }
      return { title: "What Amy's working on", layout: "grid", blocks };
    }

    case "agenda": {
      const [agenda, dash] = await Promise.all([settle(sources.agenda()), settle(sources.dashboard())]);
      const blocks: Block[] = [{ type: "widget", span: 1, widget: "clock" }, { type: "widget", span: 1, widget: "weather", data: dash?.weather ?? null }];
      if (!agenda) {
        blocks.push(unavailable("Calendar"));
      } else if (!agenda.configured) {
        blocks.push({ type: "text", span: 2, title: "Calendar", text: "Google Calendar isn't connected." });
      } else if (!agenda.events.length) {
        blocks.push({ type: "text", span: 2, title: "This week", text: "Nothing on the calendar for the next 7 days." });
      } else {
        blocks.push({
          type: "table",
          span: 4,
          title: "This week",
          columns: ["When", "What", "Where"],
          rows: agenda.events.slice(0, 15).map((e) => {
            const start = e.start?.dateTime ?? e.start?.date ?? "";
            return [formatWhen(start, !e.start?.dateTime, now, config.displayTimeZone), e.summary ?? "(No title)", e.location ?? ""];
          }),
        });
      }
      return { title: "Agenda", layout: "grid", blocks };
    }

    case "projects": {
      const [goals, tasks, progress] = await Promise.all([
        settle(db.listGoals(config, "active")),
        settle(db.listTaskContexts(config, "open")),
        settle(db.listRecentGoalProgress(config, 6)),
      ]);
      const blocks: Block[] = [
        { type: "metric", span: 1, label: "Active goals", value: goals ? String(goals.length) : "–", tone: "accent" },
        { type: "metric", span: 1, label: "Open tasks", value: tasks ? String(tasks.length) : "–", tone: "neutral" },
      ];
      if (goals?.length) {
        blocks.push({ type: "list", span: 2, title: "Goals", ordered: false, items: goals.slice(0, 8).map((g) => ({ text: g.title })) });
      }
      if (tasks?.length) {
        blocks.push({
          type: "list",
          span: 2,
          title: "Open tasks",
          ordered: false,
          items: tasks.slice(0, 8).map((t) => ({ text: t.objective, detail: t.next_action ?? undefined, state: "warn" as const })),
        });
      }
      if (progress?.length) {
        blocks.push({
          type: "list",
          span: 2,
          title: "Recent progress",
          ordered: false,
          items: progress.map((p) => ({ text: p.goal_title, detail: `${p.note ?? "progress"} · ${relativeAge(p.created_at, now)}` })),
        });
      }
      if (!goals?.length && !tasks?.length) {
        blocks.push({ type: "text", span: 2, text: "No active goals or open tasks." });
      }
      return { title: "Projects", layout: "grid", blocks };
    }
  }
}

function dayKey(d: Date, timeZone: string): string {
  return d.toLocaleDateString("en-CA", { timeZone });
}

export function formatWhen(start: string, allDay: boolean, now: Date, timeZone: string): string {
  if (!start) return "";
  // All-day events are bare dates ("2026-12-09") - no zone conversion,
  // compare as calendar days directly.
  if (allDay) {
    const today = dayKey(now, timeZone);
    const tomorrow = dayKey(new Date(now.getTime() + 86400000), timeZone);
    const label =
      start === today
        ? "Today"
        : start === tomorrow
          ? "Tomorrow"
          : new Date(`${start}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
    return `${label} · all day`;
  }
  const d = new Date(start);
  const key = dayKey(d, timeZone);
  const day =
    key === dayKey(now, timeZone)
      ? "Today"
      : key === dayKey(new Date(now.getTime() + 86400000), timeZone)
        ? "Tomorrow"
        : d.toLocaleDateString("en-US", { timeZone, weekday: "short", month: "short", day: "numeric" });
  return `${day} · ${d.toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" })}`;
}
