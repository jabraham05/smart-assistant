import type { Response } from "express";
import type { Config } from "../config.js";
import * as db from "../db.js";
import { blockName, LIVE_SOURCES, type Block, type Layout } from "./schema.js";
import { GpuMonitor, resolveLiveBlocks } from "./sources.js";
import {
  applyCommand,
  currentScene,
  describeDuration,
  describeScene,
  expire,
  initialState,
  isHome,
  isLive,
  reviveState,
  VIEW_DESCRIPTIONS,
  VIEW_NAMES,
  type CommandOutcome,
  type DisplayCommand,
  type DisplayNotification,
  type DisplayState,
  type SceneSource,
  type ViewName,
} from "./state.js";
import { buildView, createDataSources, fillWidgets, type DataSources } from "./views.js";

// What the renderer (chat-ui's /display page, opened in a kiosk browser on
// the Pi) receives - fully resolved, so it never fetches anything itself.
export interface RenderedDisplay {
  version: number;
  renderedAt: string;
  timeZone: string;
  scene: {
    id: string;
    kind: "view" | "content";
    view?: ViewName;
    title?: string;
    subtitle?: string;
    layout: Layout;
    blocks: Block[];
    source: SceneSource;
    shownAt: string;
    expiresAt: string | null;
    pinned: boolean;
    // temporary (has an expiry) | live (keeps refreshing) | persistent
    lifecycle: "temporary" | "live" | "persistent";
  };
  // What shows when a temporary scene runs out - lets the renderer show
  // "then: home screen" next to the countdown.
  returnsTo: string | null;
  notifications: DisplayNotification[];
}

const TICK_MS = 5_000;
// Live scenes (views, live-bound components) are rebuilt this often while
// showing - matches the GPU sampling rate. Identical renders aren't
// re-broadcast, so a quiet screen costs no repaints.
const LIVE_REFRESH_MS = 10_000;
const SSE_HEARTBEAT_MS = 25_000;

export class DisplayManager {
  private state: DisplayState;
  private readonly sources: DataSources;
  readonly gpu: GpuMonitor;
  private readonly clients = new Set<Response>();
  private rendered: RenderedDisplay | null = null;
  private lastRenderJson = "";
  private lastLiveRefresh = 0;
  // Serializes every state transition + render, so two concurrent commands
  // can't both read the same prior state.
  private queue: Promise<unknown> = Promise.resolve();
  private readonly tickHooks: Array<(m: DisplayManager) => Promise<void>> = [];

  constructor(private readonly config: Config) {
    this.state = initialState(new Date());
    this.sources = createDataSources(config);
    this.gpu = new GpuMonitor(config);
  }

  get dataSources(): DataSources {
    return this.sources;
  }

  async init(): Promise<void> {
    this.gpu.start();
    try {
      await db.ensureDisplayStateTable(this.config);
      const saved = await db.loadDisplayState(this.config);
      if (saved) this.state = reviveState(saved, new Date());
    } catch (e) {
      // A display that can't persist still works - it just forgets on restart.
      console.error("display: couldn't load persisted state, starting at home:", e);
    }
    await this.serialize(() => this.renderAndBroadcast(true));

    setInterval(() => {
      this.serialize(() => this.tick()).catch((e) => console.error("display: tick failed:", e));
    }, TICK_MS).unref();
    setInterval(() => {
      for (const res of this.clients) res.write(": keepalive\n\n");
    }, SSE_HEARTBEAT_MS).unref();
  }

  // Background producers (contextual.ts's health/work watcher) piggyback on
  // the same tick instead of owning their own timers.
  onTick(hook: (m: DisplayManager) => Promise<void>): void {
    this.tickHooks.push(hook);
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async command(cmd: DisplayCommand): Promise<{ outcome: CommandOutcome; display: RenderedDisplay }> {
    return this.serialize(async () => {
      // Editing a ready-made view: hand the pure state machine that view's
      // current components so it can turn it into an editable copy.
      const showing = currentScene(this.state);
      if (cmd.action === "update_content" && showing.kind === "view" && showing.view && showing.view !== "home") {
        cmd = { ...cmd, fromView: await buildView(showing.view, this.config, this.sources, new Date()) };
      }
      const { state, outcome } = applyCommand(this.state, cmd, new Date());
      if (state !== this.state) {
        this.state = state;
        await this.persist();
        await this.renderAndBroadcast(true);
      }
      // Name what's actually on screen so Amy describes it accurately (live:
      // she said the system view tracks "CPU usage" - it has no CPU card).
      const shownNow = this.rendered?.scene;
      if (outcome.ok && shownNow && shownNow.view !== "home" && /^(show_|update_)/.test(cmd.action) && shownNow.blocks.length) {
        const names = shownNow.blocks.map((b) => blockName(b)).filter(Boolean);
        return { outcome: { ...outcome, message: `${outcome.message} On screen: ${names.join(", ")}.` }, display: this.rendered! };
      }
      return { outcome, display: this.rendered! };
    });
  }

  async current(): Promise<RenderedDisplay> {
    if (!this.rendered) await this.serialize(() => this.renderAndBroadcast(true));
    return this.rendered!;
  }

  snapshot(): DisplayState {
    return this.state;
  }

  // Compact, model-readable description of what's on screen - returned by
  // the display_status tool so Amy can answer "what's on the
  // display?" and knows whether update_content applies.
  describe(): string {
    const now = Date.now();
    const scene = currentScene(this.state);
    const lines = [
      `Showing ${describeScene(scene)}${scene.source === "auto" ? " (put up automatically)" : ""}${scene.pinned ? ", pinned" : ""}${isLive(scene) ? ", live (updating)" : ""}.`,
    ];
    if (scene.expiresAt) {
      const secs = Math.max(0, Math.round((new Date(scene.expiresAt).getTime() - now) / 1000));
      lines.push(`Temporary: ${describeDuration(secs)} left, then ${describeScene(this.state.base)}.`);
    } else if (!isHome(scene)) {
      lines.push(scene.pinned ? "Stays up until you ask to change it." : "Stays up until replaced.");
    }
    // Ready-made views too: the rendered blocks are what's actually on screen.
    const blocks = scene.kind === "content" ? scene.content?.blocks : isHome(scene) ? undefined : this.rendered?.scene.blocks;
    if (blocks?.length) {
      lines.push(
        `Components: ${blocks
          .map((b) => `${b.type}${"title" in b && b.title ? ` "${b.title}"` : "label" in b && b.label ? ` "${b.label}"` : ""}${b.source ? ` [live ${b.source}]` : ""}`)
          .join(", ")}.`,
      );
    }
    if (this.state.notifications.length) {
      lines.push(`Notifications: ${this.state.notifications.map((n) => `"${n.title}"`).join(", ")}.`);
    }
    lines.push(`Connected screens: ${this.clients.size}.`);
    return lines.join(" ");
  }

  catalog() {
    return {
      views: VIEW_NAMES.map((name) => ({ name, description: VIEW_DESCRIPTIONS[name] })),
      blocks: [
        "metric {label, value, unit?, detail?, tone?}",
        "text {title?, text}",
        "list {title?, items: [string | {text, detail?, state?}], ordered?}",
        "table {title?, columns: [string], rows: [[string]]}",
        "progress {label, value 0-100, detail?}",
        "chart {title?, chart: bar|line, labels: [string], values: [number] | series: [{name, values}], unit?}",
        "code {title?, language?, code}",
        "status {title?, items: [{name, state: ok|warn|down|idle, detail?}]}",
        "image {url, caption?}",
        "diagram {title?, mermaid} | {title?, nodes: [{id, label}], edges: [{from, to, label?}], direction?: LR|TD}",
        "widget {widget: clock|weather|calendar|now_playing}",
      ],
      sources: [...LIVE_SOURCES],
    };
  }

  subscribe(res: Response): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 3000\n\n");
    if (this.rendered) res.write(`event: display\ndata: ${JSON.stringify(this.rendered)}\n\n`);
    this.clients.add(res);
    res.on("close", () => this.clients.delete(res));
  }

  private async tick(): Promise<void> {
    const now = new Date();
    const expired = expire(this.state, now);
    let changed = false;
    if (expired !== this.state) {
      this.state = expired;
      changed = true;
      await this.persist();
    }
    for (const hook of this.tickHooks) {
      // Hooks issue commands of their own via the public API - run them
      // outside this serialized section so they don't deadlock on it.
      setImmediate(() => hook(this).catch((e) => console.error("display: tick hook failed:", e)));
    }
    const scene = currentScene(this.state);
    if (changed || (isLive(scene) && this.clients.size > 0 && Date.now() - this.lastLiveRefresh >= LIVE_REFRESH_MS)) {
      await this.renderAndBroadcast(changed);
    }
  }

  private async persist(): Promise<void> {
    try {
      await db.saveDisplayState(this.config, this.state);
    } catch (e) {
      console.error("display: failed to persist state:", e);
    }
  }

  private async renderAndBroadcast(force: boolean): Promise<void> {
    const now = new Date();
    const scene = currentScene(this.state);
    const built =
      scene.kind === "view" && scene.view
        ? await buildView(scene.view, this.config, this.sources, now)
        : { ...scene.content!, blocks: await fillWidgets(scene.content!.blocks, this.sources) };
    const content = {
      ...built,
      blocks: await resolveLiveBlocks(built.blocks, { config: this.config, sources: this.sources, gpu: this.gpu, now }),
    };
    this.lastLiveRefresh = Date.now();

    const rendered: RenderedDisplay = {
      version: this.state.version,
      renderedAt: now.toISOString(),
      timeZone: this.config.displayTimeZone,
      scene: {
        id: scene.id,
        kind: scene.kind,
        view: scene.view,
        title: content.title,
        subtitle: content.subtitle,
        layout: content.layout,
        blocks: content.blocks,
        source: scene.source,
        shownAt: scene.shownAt,
        expiresAt: scene.expiresAt,
        pinned: Boolean(scene.pinned),
        lifecycle: scene.expiresAt ? "temporary" : isLive(scene) ? "live" : "persistent",
      },
      returnsTo: this.state.overlay ? describeScene(this.state.base) : null,
      notifications: this.state.notifications,
    };

    // Skip identical refreshes so a static view doesn't repaint the screen
    // every 30s for nothing.
    const { renderedAt: _ignored, ...comparable } = rendered;
    const json = JSON.stringify(comparable);
    if (!force && json === this.lastRenderJson) return;
    this.lastRenderJson = json;
    this.rendered = rendered;

    const frame = `event: display\ndata: ${JSON.stringify(rendered)}\n\n`;
    for (const res of this.clients) res.write(frame);
  }
}
