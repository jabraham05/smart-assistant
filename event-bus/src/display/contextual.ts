import type { Config } from "../config.js";
import type { EventRow } from "../db.js";
import type { DisplayCommand } from "./state.js";
import type { DisplayManager } from "./manager.js";
import { formatWhen, type HealthResult } from "./views.js";

// Contextual display control: Amy deciding on her own that something is
// worth putting on the screen. Two inputs -
//   1. events flowing through ingestEvent (research finished, coding task
//      done/needs review, a calendar event starting soon), and
//   2. a slow watcher on the display tick (a service going offline, a
//      coding task starting).
// Everything here is source:"auto", so state.ts's gate applies: it never
// replaces something the user asked to see (it's downgraded to a toast
// instead), it's always temporary, and scene changes are rate-limited.
// Deliberately a plain mapping, not an LLM call - same reasoning as
// classify.ts.

function text(v: unknown, max = 200): string | undefined {
  if (typeof v !== "string" || !v.trim()) return undefined;
  const s = v.trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function commandForEvent(event: Pick<EventRow, "source" | "type" | "payload">, config: Config): DisplayCommand | null {
  const p = (event.payload ?? {}) as Record<string, unknown>;
  switch (`${event.source}.${event.type}`) {
    case "research.research_completed": {
      const topic = text(p.topic, 80) ?? "a topic";
      if (p.failed) {
        return { action: "show_notification", source: "auto", level: "warning", title: "Research didn't finish", body: topic, key: `research:${topic}` };
      }
      const summary = text(p.summary, 1100);
      if (!summary) {
        return { action: "show_notification", source: "auto", level: "success", title: "Research finished", body: topic, key: `research:${topic}` };
      }
      return {
        action: "show_content",
        source: "auto",
        title: `Research: ${topic}`,
        subtitle: "Just finished",
        layout: "focus",
        blocks: [{ type: "text", text: summary, span: 4 }],
        durationSeconds: 10 * 60,
        // Priority 4 (completed task): takes the screen only if it's idle.
        priority: "result",
      };
    }
    case "coding_orchestrator.task_completed":
      return {
        action: "show_notification",
        source: "auto",
        level: "success",
        title: "Coding task ready",
        body: text(p.taskDescription, 160) ?? (p.prUrl ? String(p.prUrl) : undefined),
        durationSeconds: 60,
        key: `coding:${String(p.taskId ?? p.taskDescription ?? "")}`,
      };
    case "coding_orchestrator.task_needs_review":
      return {
        action: "show_notification",
        source: "auto",
        level: "warning",
        title: "Coding task needs your review",
        body: text(p.reviewerReason, 160) ?? text(p.taskDescription, 160),
        durationSeconds: 120,
        key: `coding:${String(p.taskId ?? p.taskDescription ?? "")}`,
      };
    case "coding_orchestrator.task_resource_limit":
      return {
        action: "show_notification",
        source: "auto",
        level: "warning",
        title: "Coding task hit its limit",
        body: text(p.taskDescription, 160),
        durationSeconds: 120,
        key: `coding:${String(p.taskId ?? p.taskDescription ?? "")}`,
      };
    case "google_calendar.event_starting_soon": {
      const start = typeof p.start === "string" ? p.start : "";
      return {
        action: "show_notification",
        source: "auto",
        level: "info",
        title: text(p.summary, 80) ?? "Event starting soon",
        body: start ? `Starts ${formatWhen(start, !start.includes("T"), new Date(), config.displayTimeZone).replace(/^Today · /, "at ")}` : "Starting soon",
        durationSeconds: 5 * 60,
        key: `calendar:${String(p.eventId ?? p.summary ?? "")}`,
      };
    }
    default:
      return null;
  }
}

// Called from ingest.ts for every ingested event. Fire-and-forget: the
// display must never slow down or break event ingestion.
export function displayEvent(manager: DisplayManager | undefined, config: Config, event: EventRow): void {
  if (!manager || !config.displayAutoEnabled) return;
  const cmd = commandForEvent(event, config);
  if (!cmd) return;
  manager.command(cmd).catch((e) => console.error(`display: contextual update for ${event.source}.${event.type} failed:`, e));
}

const WATCH_INTERVAL_MS = 60_000;
// A service has to fail this many polls in a row before it's announced -
// a container restart shouldn't flash a critical alert on the wall.
const DOWN_AFTER_FAILURES = 2;

interface WatchState {
  lastRun: number;
  failures: Record<string, number>;
  announcedDown: Set<string>;
  codingActive: number | null;
}

// Pure transition logic for the watcher, separated for testing.
export function healthTransitions(
  health: HealthResult[],
  state: Pick<WatchState, "failures" | "announcedDown">,
): DisplayCommand[] {
  const commands: DisplayCommand[] = [];
  for (const h of health) {
    if (h.state === "down") {
      state.failures[h.name] = (state.failures[h.name] ?? 0) + 1;
      if (state.failures[h.name] >= DOWN_AFTER_FAILURES && !state.announcedDown.has(h.name)) {
        state.announcedDown.add(h.name);
        // Priority 2 (critical alert): interrupts anything that isn't
        // pinned, for 5 minutes, then hands the screen back; over a pinned
        // view it becomes a critical toast instead (state.ts).
        commands.push({
          action: "show_content",
          source: "auto",
          priority: "critical",
          title: `${h.name} is offline`,
          subtitle: `Amy's ${h.name.toLowerCase()} service is ${h.detail ?? "unreachable"}.`,
          layout: "grid",
          blocks: [
            { type: "status", title: "Services", source: "services", span: 2 },
            { type: "metric", label: "Services", source: "services.up", span: 2 },
          ],
          durationSeconds: 5 * 60,
        });
      }
    } else {
      state.failures[h.name] = 0;
      if (state.announcedDown.delete(h.name)) {
        commands.push({
          action: "show_notification",
          source: "auto",
          level: "success",
          title: `${h.name} is back online`,
          durationSeconds: 30,
          key: `up:${h.name}`,
        });
      }
    }
  }
  return commands;
}

export function startDisplayWatcher(manager: DisplayManager, config: Config): void {
  if (!config.displayAutoEnabled) return;
  const watch: WatchState = { lastRun: 0, failures: {}, announcedDown: new Set(), codingActive: null };
  let running = false;

  manager.onTick(async (m) => {
    if (running || Date.now() - watch.lastRun < WATCH_INTERVAL_MS) return;
    running = true;
    watch.lastRun = Date.now();
    try {
      const [health, work] = await Promise.all([
        m.dataSources.health().catch(() => undefined),
        m.dataSources.work().catch(() => undefined),
      ]);
      for (const cmd of health ? healthTransitions(health, watch) : []) await m.command(cmd);

      // A coding task just started - long-running, so show its progress.
      // Only on the 0 -> n edge, and the auto gate still applies (won't
      // replace anything the user put up).
      if (work) {
        const active = work.coding.length;
        if (watch.codingActive === 0 && active > 0) {
          // Priority 3 (active task progress): only if the screen is idle.
          await m.command({ action: "show_view", source: "auto", view: "activity", durationSeconds: 30 * 60, priority: "task" });
        }
        watch.codingActive = active;
      }
    } finally {
      running = false;
    }
  });
}
