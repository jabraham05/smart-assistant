import { randomUUID } from "node:crypto";
import { blockName, normalizeBlocks, normalizeScene, SceneValidationError, type SceneContent } from "./schema.js";

// Pure display-state machine: every command is (state, command, now) ->
// (new state, outcome). No I/O here - manager.ts owns persistence, live
// data and broadcasting - so the priority rules below are unit-testable
// without a database or a clock.
//
// Two layers, so "show this for 10 minutes" never loses what was there:
//   base    - the persistent scene (home view by default). Stays until
//             something else persistent replaces it.
//   overlay - an optional temporary scene on top, with an expiry. When it
//             expires the base shows again.
// Plus a short list of notification toasts drawn over whichever is showing.

export const VIEW_NAMES = ["home", "system", "activity", "agenda", "projects"] as const;
export type ViewName = (typeof VIEW_NAMES)[number];

export const VIEW_DESCRIPTIONS: Record<ViewName, string> = {
  home: "Ambient home screen: clock, weather, next calendar events, what's playing, and a one-line note on what Amy is busy with.",
  system: "System monitoring: Ollama models loaded and VRAM use, health of every Amy service, active coding/research work.",
  activity: "What Amy is working on right now: running coding tasks, running and queued research, learning mode, recent activity.",
  agenda: "Calendar for the coming week plus today's weather.",
  projects: "Active goals, open tasks and recent project activity.",
};

// Who asked. "user" = Amy acting on an explicit chat request (the
// display_* tools); "auto" = Amy deciding on her own that something
// is worth showing (contextual.ts). An explicit request always outranks an
// automatic one - see applyCommand's auto gate.
export type SceneSource = "user" | "auto" | "system";

export interface Scene {
  id: string;
  kind: "view" | "content";
  view?: ViewName;
  content?: SceneContent;
  source: SceneSource;
  shownAt: string;
  expiresAt: string | null;
  // Pinned = "keep this up while I work": nothing automatic may replace it,
  // not even a critical alert (that becomes a toast instead). Only another
  // explicit request changes it.
  pinned?: boolean;
}

// How much an automatic scene may interrupt (priority table in
// docs/amy-display.md): a critical alert may take over anything that isn't
// pinned; task progress and finished results only take the screen when it
// is idle (home) or already showing something automatic.
export type AutoPriority = "critical" | "task" | "result";

export type NotificationLevel = "info" | "success" | "warning" | "critical";

export interface DisplayNotification {
  id: string;
  title: string;
  body?: string;
  level: NotificationLevel;
  source: SceneSource;
  // Dedup key - an automatic notification with the same key isn't
  // re-raised while it's still on screen or within AUTO_NOTIFY_DEDUP_MS.
  key?: string;
  createdAt: string;
  expiresAt: string;
}

export interface DisplayState {
  base: Scene;
  overlay: Scene | null;
  // A temporary user scene a critical alert interrupted - restored when
  // the alert expires (if its own time hasn't run out meanwhile).
  interrupted?: Scene | null;
  notifications: DisplayNotification[];
  lastAutoSceneAt: string | null;
  // key -> last raised at, for auto-notification dedup across expiry.
  recentAutoKeys: Record<string, string>;
  version: number;
  updatedAt: string;
}

export interface ContentInput {
  title?: unknown;
  subtitle?: unknown;
  layout?: unknown;
  blocks?: unknown;
}

export type DisplayCommand =
  | {
      action: "show_view";
      source: SceneSource;
      view: string;
      durationSeconds?: number | null;
      pin?: boolean;
      priority?: AutoPriority;
    }
  | ({
      action: "show_content";
      source: SceneSource;
      durationSeconds?: number | null;
      pin?: boolean;
      priority?: AutoPriority;
    } & ContentInput)
  | ({
      action: "update_content";
      source: SceneSource;
      appendBlocks?: unknown;
      removeBlocks?: unknown;
      // Set by the manager (not callers) when a ready-made view is showing:
      // that view's current components, so the edit turns it into an
      // editable copy instead of failing (state.ts stays pure/sync).
      fromView?: SceneContent;
    } & ContentInput)
  | { action: "pin"; source: SceneSource; pinned: boolean }
  | { action: "clear_display"; source: SceneSource }
  | { action: "set_duration"; source: SceneSource; durationSeconds: number | null }
  | {
      action: "show_notification";
      source: SceneSource;
      title: string;
      body?: string;
      level?: string;
      durationSeconds?: number | null;
      key?: string;
    }
  | { action: "dismiss_notifications"; source: SceneSource };

export interface CommandOutcome {
  ok: boolean;
  // What actually happened, in words Amy can relay ("Showing the system
  // view for 10 minutes", "Kept your project view up; raised a
  // notification instead").
  message: string;
  warnings: string[];
  // Set when an automatic scene was turned into a notification (or
  // dropped) because the screen was busy with something the user asked for.
  downgraded?: "notification" | "dropped";
}

export const LIMITS = {
  minDurationSeconds: 5,
  maxDurationSeconds: 24 * 60 * 60,
  defaultNotificationSeconds: 20,
  maxNotificationSeconds: 10 * 60,
  maxNotifications: 3,
  // Automatic scenes are always temporary, and never longer than this.
  defaultAutoSceneSeconds: 10 * 60,
  maxAutoSceneSeconds: 30 * 60,
} as const;

// Code-enforced pacing for unprompted display changes (prompt-level "be
// sparing" isn't a cap). One automatic scene change per 2 minutes; the
// same automatic notification at most once per 10 minutes.
export const AUTO_SCENE_COOLDOWN_MS = 2 * 60 * 1000;
export const AUTO_NOTIFY_DEDUP_MS = 10 * 60 * 1000;

export function homeScene(now: Date): Scene {
  return { id: "home", kind: "view", view: "home", source: "system", shownAt: now.toISOString(), expiresAt: null };
}

export function initialState(now: Date): DisplayState {
  return {
    base: homeScene(now),
    overlay: null,
    notifications: [],
    lastAutoSceneAt: null,
    recentAutoKeys: {},
    version: 1,
    updatedAt: now.toISOString(),
  };
}

export function currentScene(state: DisplayState): Scene {
  return state.overlay ?? state.base;
}

export function isHome(scene: Scene): boolean {
  return scene.kind === "view" && scene.view === "home";
}

function clampDuration(seconds: number | null | undefined, max: number = LIMITS.maxDurationSeconds): number | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.round(Math.min(max, Math.max(LIMITS.minDurationSeconds, seconds)));
}

function plus(now: Date, seconds: number): string {
  return new Date(now.getTime() + seconds * 1000).toISOString();
}

export function describeDuration(seconds: number): string {
  if (seconds < 90) return `${seconds} seconds`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} minutes`;
  return `${Math.round((seconds / 3600) * 10) / 10} hours`;
}

// Live = keeps refreshing while it's up: a predefined view, or content with
// live-bound components / live widgets.
export function isLive(scene: Scene): boolean {
  if (scene.kind === "view") return true;
  return (scene.content?.blocks ?? []).some((b) => b.source || (b.type === "widget" && b.widget !== "clock"));
}

export function describeScene(scene: Scene): string {
  if (scene.kind === "view") return scene.view === "home" ? "the home screen" : `the ${scene.view} view`;
  return scene.content?.title ? `"${scene.content.title}"` : "custom content";
}

function bump(state: DisplayState, now: Date, patch: Partial<DisplayState>): DisplayState {
  return { ...state, ...patch, version: state.version + 1, updatedAt: now.toISOString() };
}

function isViewName(v: string): v is ViewName {
  return (VIEW_NAMES as readonly string[]).includes(v);
}

// Drops an expired overlay and expired notifications. Returns the same
// object when nothing changed, so callers can cheaply tell whether to
// broadcast.
export function expire(state: DisplayState, now: Date): DisplayState {
  const t = now.getTime();
  const overlayExpired = state.overlay?.expiresAt ? new Date(state.overlay.expiresAt).getTime() <= t : false;
  const notifications = state.notifications.filter((n) => new Date(n.expiresAt).getTime() > t);
  // A persistent-looking base can still carry an expiry if it was restored
  // from an older state - treat it the same way.
  const baseExpired = state.base.expiresAt ? new Date(state.base.expiresAt).getTime() <= t : false;
  if (!overlayExpired && !baseExpired && notifications.length === state.notifications.length) return state;
  const interrupted = state.interrupted;
  const restore =
    overlayExpired && interrupted && (!interrupted.expiresAt || new Date(interrupted.expiresAt).getTime() > t) ? interrupted : null;
  return bump(state, now, {
    overlay: overlayExpired ? restore : state.overlay,
    interrupted: overlayExpired ? null : state.interrupted,
    base: baseExpired ? homeScene(now) : state.base,
    notifications,
  });
}

function addNotification(
  state: DisplayState,
  now: Date,
  input: { title: string; body?: string; level?: string; durationSeconds?: number | null; key?: string; source: SceneSource },
): { state: DisplayState; outcome: CommandOutcome } {
  const title = input.title.trim().slice(0, 100);
  if (!title) return { state, outcome: { ok: false, message: "A notification needs a title.", warnings: [] } };

  if (input.source === "auto" && input.key) {
    const onScreen = state.notifications.some((n) => n.key === input.key);
    const last = state.recentAutoKeys[input.key];
    if (onScreen || (last && now.getTime() - new Date(last).getTime() < AUTO_NOTIFY_DEDUP_MS)) {
      return { state, outcome: { ok: false, message: "Already notified about this recently.", warnings: [], downgraded: "dropped" } };
    }
  }

  const level: NotificationLevel = (["info", "success", "warning", "critical"] as const).includes(input.level as NotificationLevel)
    ? (input.level as NotificationLevel)
    : "info";
  const seconds = clampDuration(input.durationSeconds, LIMITS.maxNotificationSeconds) ?? LIMITS.defaultNotificationSeconds;
  const notification: DisplayNotification = {
    id: randomUUID(),
    title,
    body: input.body?.trim().slice(0, 300) || undefined,
    level,
    source: input.source,
    key: input.key,
    createdAt: now.toISOString(),
    expiresAt: plus(now, seconds),
  };

  // Newest last; past the cap, drop the oldest non-critical first.
  let notifications = [...state.notifications, notification];
  while (notifications.length > LIMITS.maxNotifications) {
    const idx = notifications.findIndex((n) => n.level !== "critical");
    notifications.splice(idx >= 0 ? idx : 0, 1);
  }

  // Prune dedup keys older than the window so the map can't grow forever.
  const recentAutoKeys: Record<string, string> = {};
  for (const [k, at] of Object.entries(state.recentAutoKeys)) {
    if (now.getTime() - new Date(at).getTime() < AUTO_NOTIFY_DEDUP_MS) recentAutoKeys[k] = at;
  }
  if (input.source === "auto" && input.key) recentAutoKeys[input.key] = now.toISOString();

  return {
    state: bump(state, now, { notifications, recentAutoKeys }),
    outcome: { ok: true, message: `Showing a notification for ${describeDuration(seconds)}.`, warnings: [] },
  };
}

// Whether an automatic (unrequested) scene may take the screen right now.
// It may only replace the home screen or another automatic scene - never
// something the user asked for - and only once per cooldown window.
export function autoSceneBlockedReason(state: DisplayState, now: Date, priority: AutoPriority = "result"): string | null {
  const current = currentScene(state);
  if (current.pinned) return `${describeScene(current)} is pinned`;
  // Critical alerts may interrupt anything unpinned, and aren't subject to
  // the cooldown (they're already deduped per service by contextual.ts).
  if (priority === "critical") return null;
  if (!isHome(current) && current.source !== "auto") {
    return `the display is showing ${describeScene(current)}, which you asked for`;
  }
  if (state.lastAutoSceneAt && now.getTime() - new Date(state.lastAutoSceneAt).getTime() < AUTO_SCENE_COOLDOWN_MS) {
    return "the display changed on its own very recently";
  }
  return null;
}

function placeScene(
  state: DisplayState,
  now: Date,
  scene: Omit<Scene, "shownAt" | "expiresAt">,
  durationSeconds: number | null | undefined,
  warnings: string[],
  opts: { pin?: boolean; priority?: AutoPriority } = {},
): { state: DisplayState; outcome: CommandOutcome } {
  const label = describeScene(scene as Scene);

  if (scene.source === "auto") {
    const priority = opts.priority ?? "result";
    const blocked = autoSceneBlockedReason(state, now, priority);
    if (blocked) {
      // Don't lose the information - surface it as a toast instead.
      const title = scene.content?.title ?? (scene.view ? `${scene.view[0].toUpperCase()}${scene.view.slice(1)} update` : "Update");
      const { state: next, outcome } = addNotification(state, now, {
        title,
        body: scene.content?.subtitle,
        level: priority === "critical" ? "critical" : "info",
        source: "auto",
        key: `scene:${title}`,
        durationSeconds: priority === "critical" ? 10 * 60 : undefined,
      });
      return {
        state: next,
        outcome: {
          ok: outcome.ok,
          message: `Didn't change the screen because ${blocked}; ${outcome.ok ? "raised a notification instead" : "skipped"}.`,
          warnings,
          downgraded: outcome.ok ? "notification" : "dropped",
        },
      };
    }
    // Automatic scenes are always temporary, so the screen drifts back to
    // whatever was there on its own.
    const seconds = clampDuration(durationSeconds, LIMITS.maxAutoSceneSeconds) ?? LIMITS.defaultAutoSceneSeconds;
    // A critical alert over a temporary user scene keeps that scene to
    // restore afterwards, rather than discarding it.
    const interrupted = state.overlay && state.overlay.source !== "auto" ? state.overlay : (state.interrupted ?? null);
    return {
      state: bump(state, now, {
        overlay: { ...scene, shownAt: now.toISOString(), expiresAt: plus(now, seconds) },
        interrupted,
        lastAutoSceneAt: now.toISOString(),
      }),
      outcome: { ok: true, message: `Showing ${label} for ${describeDuration(seconds)}.`, warnings },
    };
  }

  const seconds = clampDuration(durationSeconds);
  const live = isLive(scene as Scene) ? " (live - it keeps updating)" : "";
  if (seconds !== null && !opts.pin) {
    return {
      state: bump(state, now, {
        overlay: { ...scene, shownAt: now.toISOString(), expiresAt: plus(now, seconds) },
        interrupted: null,
      }),
      outcome: {
        ok: true,
        message: `Showing ${label} for ${describeDuration(seconds)}, then going back to ${describeScene(state.base)}.`,
        warnings,
      },
    };
  }
  return {
    state: bump(state, now, {
      base: { ...scene, shownAt: now.toISOString(), expiresAt: null, pinned: Boolean(opts.pin) },
      overlay: null,
      interrupted: null,
    }),
    outcome: {
      ok: true,
      message: opts.pin
        ? `Showing ${label}${live}, pinned - nothing automatic will replace it until you ask.`
        : `Showing ${label}${live} until something replaces it.`,
      warnings,
    },
  };
}

export function applyCommand(
  prev: DisplayState,
  command: DisplayCommand,
  now: Date,
): { state: DisplayState; outcome: CommandOutcome } {
  const state = expire(prev, now);
  const fail = (message: string): { state: DisplayState; outcome: CommandOutcome } => ({
    state,
    outcome: { ok: false, message, warnings: [] },
  });

  // Automatic producers may only show things, never take things down.
  if (command.source === "auto" && !["show_view", "show_content", "show_notification"].includes(command.action)) {
    return fail(`automatic updates can't ${command.action.replace("_", " ")}`);
  }

  switch (command.action) {
    case "show_view": {
      const view = String(command.view ?? "").toLowerCase().trim();
      if (!isViewName(view)) return fail(`Unknown view "${command.view}". Available: ${VIEW_NAMES.join(", ")}.`);
      if (view === "home" && command.source !== "auto") {
        return {
          state: bump(state, now, { base: homeScene(now), overlay: null, interrupted: null }),
          outcome: { ok: true, message: "Showing the home screen.", warnings: [] },
        };
      }
      return placeScene(state, now, { id: randomUUID(), kind: "view", view, source: command.source }, command.durationSeconds, [], {
        pin: command.pin,
        priority: command.priority,
      });
    }

    case "show_content": {
      try {
        const { content, warnings } = normalizeScene(command);
        return placeScene(state, now, { id: randomUUID(), kind: "content", content, source: command.source }, command.durationSeconds, warnings, {
          pin: command.pin,
          priority: command.priority,
        });
      } catch (e) {
        if (e instanceof SceneValidationError) return fail(e.message);
        throw e;
      }
    }

    case "update_content": {
      const current = state.overlay ?? state.base;
      // A ready-made view becomes an editable copy of itself ("add GPU
      // temperature" over the system view) - live-bound components stay live.
      const target: Scene =
        current.kind === "view" && command.fromView && !isHome(current)
          ? { ...current, kind: "content", view: undefined, content: { ...command.fromView, title: command.fromView.title ?? current.view } }
          : current;
      if (target.kind !== "content" || !target.content) {
        return fail(
          `The display is showing ${describeScene(target)}, not something that can be edited - use display_show to put something new up instead.`,
        );
      }
      const warnings: string[] = [];
      let blocks = target.content.blocks;
      if (command.blocks !== undefined) blocks = normalizeBlocks(command.blocks, warnings);
      if (command.removeBlocks !== undefined) {
        const names = (Array.isArray(command.removeBlocks) ? command.removeBlocks : [command.removeBlocks])
          .filter((n): n is string => typeof n === "string" && n.trim().length > 0)
          .map((n) => n.trim().toLowerCase());
        const before = blocks.length;
        blocks = blocks.filter((b) => {
          const name = blockName(b).toLowerCase();
          return !names.some((n) => name === n || name.includes(n));
        });
        if (blocks.length === before && names.length) warnings.push(`nothing matched ${names.map((n) => `"${n}"`).join(", ")} to remove`);
      }
      if (command.appendBlocks !== undefined) {
        // Skip anything already on screen (same live source, or same name).
        const already: string[] = [];
        const fresh = normalizeBlocks(command.appendBlocks, warnings).filter((nb) => {
          const dup = blocks.some(
            (b) => (nb.source && b.source === nb.source && b.type === nb.type) || (!nb.source && blockName(b).toLowerCase() === blockName(nb).toLowerCase()),
          );
          if (dup) already.push(blockName(nb) || nb.source || nb.type);
          return !dup;
        });
        if (already.length) warnings.push(`already on screen, not added again: ${already.join(", ")}`);
        const onlyDuplicates =
          !fresh.length && already.length && command.blocks === undefined && command.removeBlocks === undefined &&
          command.title === undefined && command.subtitle === undefined && command.layout === undefined;
        if (onlyDuplicates) {
          return {
            state,
            outcome: { ok: true, message: `${already.join(" and ")} ${already.length > 1 ? "are" : "is"} already on ${describeScene(current)} - nothing to add.`, warnings: [] },
          };
        }
        blocks = [...blocks, ...fresh];
      }
      if (!blocks.length) return { state, outcome: { ok: false, message: "That update would leave nothing on screen.", warnings } };
      if (blocks.length > 12) {
        warnings.push("too many blocks - kept the latest 12");
        blocks = blocks.slice(-12);
      }
      const merged = normalizeScene({
        title: command.title ?? target.content.title,
        subtitle: command.subtitle ?? target.content.subtitle,
        layout: command.layout ?? target.content.layout,
        blocks,
      });
      const updated: Scene = { ...target, content: merged.content };
      return {
        state: bump(state, now, state.overlay ? { overlay: updated } : { base: updated }),
        outcome: { ok: true, message: `Updated ${describeScene(updated)}.`, warnings: [...warnings, ...merged.warnings] },
      };
    }

    case "clear_display":
      return {
        state: bump(state, now, { base: homeScene(now), overlay: null, interrupted: null, notifications: [] }),
        outcome: { ok: true, message: "Cleared the display - back to the home screen.", warnings: [] },
      };

    case "set_duration": {
      const seconds = clampDuration(command.durationSeconds);
      if (state.overlay) {
        if (seconds === null) {
          // "Keep this up" - promote the temporary scene to the persistent one.
          const promoted: Scene = { ...state.overlay, expiresAt: null };
          return {
            state: bump(state, now, { base: promoted, overlay: null }),
            outcome: { ok: true, message: `Keeping ${describeScene(promoted)} on screen until something replaces it.`, warnings: [] },
          };
        }
        return {
          state: bump(state, now, { overlay: { ...state.overlay, expiresAt: plus(now, seconds) } }),
          outcome: { ok: true, message: `Showing ${describeScene(state.overlay)} for ${describeDuration(seconds)} more.`, warnings: [] },
        };
      }
      if (seconds === null) {
        return { state, outcome: { ok: true, message: `${describeScene(state.base)} already stays up until replaced.`, warnings: [] } };
      }
      if (isHome(state.base)) return fail("The home screen is already showing - there's nothing to put on a timer.");
      return {
        state: bump(state, now, {
          overlay: { ...state.base, expiresAt: plus(now, seconds), pinned: false },
          base: homeScene(now),
        }),
        outcome: {
          ok: true,
          message: `Showing ${describeScene(state.base)} for ${describeDuration(seconds)}, then the home screen.`,
          warnings: [],
        },
      };
    }

    case "pin": {
      if (!command.pinned) {
        const target = state.overlay ?? state.base;
        if (!target.pinned) return { state, outcome: { ok: true, message: `${describeScene(target)} wasn't pinned.`, warnings: [] } };
        const unpinned: Scene = { ...target, pinned: false };
        return {
          state: bump(state, now, state.overlay ? { overlay: unpinned } : { base: unpinned }),
          outcome: { ok: true, message: `Unpinned ${describeScene(unpinned)} - it stays up, but automatic updates may replace it now.`, warnings: [] },
        };
      }
      const target = state.overlay && state.overlay.source !== "auto" ? state.overlay : state.base;
      if (isHome(target) && !state.overlay) {
        return fail("The home screen is showing - put something on the display first, then pin it.");
      }
      // Pinning makes it persistent (no expiry) as well as protected.
      const pinnedScene: Scene = { ...target, expiresAt: null, pinned: true };
      return {
        state: bump(state, now, { base: pinnedScene, overlay: null, interrupted: null }),
        outcome: {
          ok: true,
          message: `Pinned ${describeScene(pinnedScene)} - it stays up until you ask me to change it.`,
          warnings: [],
        },
      };
    }

    case "show_notification":
      return addNotification(state, now, command);

    case "dismiss_notifications":
      if (!state.notifications.length) return { state, outcome: { ok: true, message: "No notifications to dismiss.", warnings: [] } };
      return {
        state: bump(state, now, { notifications: [] }),
        outcome: { ok: true, message: "Dismissed the notifications.", warnings: [] },
      };
  }
}

// Loose structural check for state restored from the database, so a
// schema change between versions degrades to a fresh home screen instead
// of crashing the renderer.
export function reviveState(raw: unknown, now: Date): DisplayState {
  const fresh = initialState(now);
  if (typeof raw !== "object" || raw === null) return fresh;
  const s = raw as Partial<DisplayState>;
  const okScene = (sc: unknown): sc is Scene =>
    typeof sc === "object" && sc !== null && ((sc as Scene).kind === "view" ? isViewName(String((sc as Scene).view)) : Array.isArray((sc as Scene).content?.blocks));
  return expire(
    {
      base: okScene(s.base) ? s.base : fresh.base,
      overlay: okScene(s.overlay) ? s.overlay : null,
      interrupted: okScene(s.interrupted) ? s.interrupted : null,
      notifications: Array.isArray(s.notifications) ? s.notifications : [],
      lastAutoSceneAt: typeof s.lastAutoSceneAt === "string" ? s.lastAutoSceneAt : null,
      recentAutoKeys: typeof s.recentAutoKeys === "object" && s.recentAutoKeys !== null ? s.recentAutoKeys : {},
      version: typeof s.version === "number" ? s.version : 1,
      updatedAt: typeof s.updatedAt === "string" ? s.updatedAt : now.toISOString(),
    },
    now,
  );
}
