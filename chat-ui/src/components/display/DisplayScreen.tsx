"use client";

import { useEffect, useState } from "react";
import type { DisplayBlock, DisplayNotification, RenderedDisplay } from "@/types/display";
import { Block, Calendar, Clock, Indicator, Music, Weather } from "./DisplayBlocks";
import type { CalendarItem, NowPlaying, WeatherData } from "@/types/display";

// Amy's Display renderer (docs/amy-display.md). A thin client by design:
// it subscribes to the display stream and draws whatever scene it's sent.
// It never decides what to show - that's event-bus's display manager,
// driven by Amy.

const SPAN_CLASS: Record<DisplayBlock["span"], string> = {
  1: "col-span-1",
  2: "col-span-2",
  3: "col-span-2 lg:col-span-3",
  4: "col-span-2 lg:col-span-4",
};

const LEVEL_STYLE: Record<DisplayNotification["level"], { ring: string; glyph: string; color: string }> = {
  info: { ring: "border-indigo-400/40", glyph: "●", color: "#818cf8" },
  success: { ring: "border-emerald-400/40", glyph: "✓", color: "#0aac23" },
  warning: { ring: "border-amber-400/50", glyph: "▲", color: "#fbb315" },
  critical: { ring: "border-rose-500/70", glyph: "■", color: "#dc3c3d" },
};

function useDisplayStream() {
  const [display, setDisplay] = useState<RenderedDisplay | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    // Fallback first paint even if the stream is slow to open.
    fetch("/api/display/state", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.display) setDisplay((cur) => cur ?? data.display);
      })
      .catch(() => undefined);

    // Set once a live connection drops. The next successful reconnect then
    // reloads the whole page instead of just resuming: a drop usually means
    // chat-ui or event-bus was redeployed, and a kiosk otherwise keeps
    // running the old build's JS until its daily reload (real gap: a
    // layout fix didn't reach the Pi after a rebuild for exactly this reason).
    let dropped = false;
    let everConnected = false;

    const connect = () => {
      source = new EventSource("/api/display/stream");
      source.addEventListener("display", (e) => {
        if (dropped) {
          window.location.reload();
          return;
        }
        everConnected = true;
        setConnected(true);
        setDisplay(JSON.parse((e as MessageEvent).data));
      });
      source.onopen = () => setConnected(true);
      source.onerror = () => {
        if (everConnected) dropped = true;
        setConnected(false);
        // A 502 from the proxy closes the EventSource for good - reopen it
        // ourselves rather than relying on the browser's built-in retry.
        if (source?.readyState === EventSource.CLOSED && !closed) {
          retry = setTimeout(connect, 5000);
        }
      };
    };
    connect();

    // A kiosk runs for weeks - reload once a day to pick up new builds and
    // shed any slow leaks.
    const reload = setTimeout(() => window.location.reload(), 24 * 60 * 60 * 1000);

    return () => {
      closed = true;
      source?.close();
      clearTimeout(retry);
      clearTimeout(reload);
    };
  }, []);

  return { display, connected };
}

function useNow(intervalMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

function Countdown({ shownAt, expiresAt, returnsTo }: { shownAt: string; expiresAt: string; returnsTo: string | null }) {
  const now = useNow(1000);
  const start = new Date(shownAt).getTime();
  const end = new Date(expiresAt).getTime();
  const left = Math.max(0, end - now);
  const pct = end > start ? Math.max(0, Math.min(100, (left / (end - start)) * 100)) : 0;
  const mins = Math.floor(left / 60000);
  const secs = Math.floor((left % 60000) / 1000);
  return (
    <div className="flex items-center gap-3 text-sm text-zinc-500">
      <span className="tabular-nums">
        {mins > 0 ? `${mins}m ` : ""}
        {secs}s{returnsTo ? ` · then ${returnsTo}` : ""}
      </span>
      <span className="h-1 w-28 overflow-hidden rounded-full bg-white/10">
        <span className="block h-full rounded-full bg-zinc-400 transition-[width] duration-1000 ease-linear" style={{ width: `${pct}%` }} />
      </span>
    </div>
  );
}

function Notifications({ items }: { items: DisplayNotification[] }) {
  const now = useNow(1000);
  const visible = items.filter((n) => new Date(n.expiresAt).getTime() > now);
  if (!visible.length) return null;
  return (
    <div className="pointer-events-none fixed bottom-8 right-8 z-20 flex w-[30rem] max-w-[calc(100vw-4rem)] flex-col gap-3">
      {visible.map((n) => {
        const s = LEVEL_STYLE[n.level];
        return (
          <div
            key={n.id}
            className={`display-enter rounded-2xl border bg-zinc-900/95 px-6 py-5 shadow-2xl shadow-black/60 backdrop-blur ${s.ring} ${
              n.level === "critical" ? "animate-pulse" : ""
            }`}
          >
            <p className="flex items-baseline gap-3 text-2xl text-zinc-50">
              <span aria-hidden style={{ color: s.color }}>
                {s.glyph}
              </span>
              {n.title}
            </p>
            {n.body && <p className="mt-1 pl-8 text-lg text-zinc-400">{n.body}</p>}
          </div>
        );
      })}
    </div>
  );
}

// The idle/home screen gets its own quiet, card-less composition - it's
// what the wall shows most of the time, so it should read as ambient, not
// as a dashboard. Built from the same live widget blocks the home view
// sends; any other scene uses the generic block layouts below.
function AmbientHome({
  blocks,
  subtitle,
  timeZone,
  connected,
}: {
  blocks: DisplayBlock[];
  subtitle?: string;
  timeZone: string;
  connected: boolean;
}) {
  const widget = (name: string) => blocks.find((b) => b.type === "widget" && b.widget === name) as
    | Extract<DisplayBlock, { type: "widget" }>
    | undefined;
  const weather = widget("weather");
  const calendar = widget("calendar");
  const music = widget("now_playing");
  const indicators = blocks.filter((b): b is Extract<DisplayBlock, { type: "metric" }> => b.type === "metric");
  return (
    <div className="flex flex-1 flex-col justify-between gap-8">
      <div className="flex items-start justify-between gap-12">
        <Clock timeZone={timeZone} big />
        <div className="flex flex-col items-end gap-6">
          {/* Amy's connection status - only the screen itself knows this. */}
          <p className={`flex items-center gap-2.5 text-lg ${connected ? "text-zinc-300" : "text-amber-300"}`}>
            <span className="relative flex h-2.5 w-2.5">
              {connected && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-40" />}
              <span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${connected ? "bg-emerald-400" : "bg-amber-400"}`} />
            </span>
            {connected ? "Amy online" : "Reconnecting to Amy…"}
          </p>
          {weather && <Weather data={weather.data as WeatherData | null} />}
        </div>
      </div>
      {indicators.length > 0 && (
        <div className="grid grid-cols-4 gap-8 border-t border-white/[0.06] pt-6">
          {indicators.map((b, i) => (
            <Indicator key={i} block={b} />
          ))}
        </div>
      )}
      <div className="grid grid-cols-2 items-end gap-16 border-t border-white/[0.06] pt-6">
        <div>
          <p className="mb-4 text-xs font-medium uppercase tracking-[0.2em] text-zinc-500">Coming up</p>
          {calendar && <Calendar data={calendar.data as CalendarItem[] | undefined} timeZone={timeZone} />}
        </div>
        <div>
          {music && <Music data={music.data as NowPlaying | null} />}
          {subtitle && <p className="mt-4 text-lg font-light text-indigo-300/70">{subtitle}</p>}
        </div>
      </div>
    </div>
  );
}

export function DisplayScreen() {
  const { display, connected } = useDisplayStream();

  if (!display) {
    return (
      <main className="flex h-dvh items-center justify-center bg-black text-xl text-zinc-600">
        <span className="animate-pulse">Connecting to Amy…</span>
      </main>
    );
  }

  const { scene, timeZone } = display;
  const focus = scene.layout === "focus";
  const isHome = scene.kind === "view" && scene.view === "home";

  let body: React.ReactNode;
  if (isHome) {
    body = <AmbientHome blocks={scene.blocks} subtitle={scene.subtitle} timeZone={timeZone} connected={connected} />;
  } else if (focus) {
    body = (
      // Wide components (diagrams, charts, tables, code) get the full width;
      // text/metrics stay at a readable measure.
      <div
        className={`mx-auto flex w-full flex-1 flex-col justify-center gap-6 ${
          scene.blocks.some((b) => ["diagram", "chart", "table", "code"].includes(b.type)) ? "" : "max-w-6xl"
        }`}
      >
        {scene.blocks.map((b, i) => (
          <Block key={i} block={b} timeZone={timeZone} focus={scene.blocks.length === 1} />
        ))}
      </div>
    );
  } else if (scene.layout === "columns") {
    body = (
      <div
        className="grid flex-1 auto-rows-min gap-6"
        style={{ gridTemplateColumns: `repeat(${Math.min(scene.blocks.length, 4)}, minmax(0, 1fr))` }}
      >
        {scene.blocks.map((b, i) => (
          <Block key={i} block={b} timeZone={timeZone} focus={false} />
        ))}
      </div>
    );
  } else {
    // When small cards (metric/progress) share a scene with tall components
    // (charts, tables, lists, diagrams...), the tall ones span two rows and
    // the grid packs densely - four metrics sit as a 2x2 beside a chart
    // instead of every card stretching to the chart's height.
    const compact = (b: DisplayBlock) => b.type === "metric" || b.type === "progress";
    const mixed = scene.blocks.filter(compact).length >= 2 && scene.blocks.some((b) => !compact(b));
    body = (
      <div className={`grid flex-1 auto-rows-min grid-cols-2 gap-6 lg:grid-cols-4 ${mixed ? "grid-flow-row-dense" : ""}`}>
        {scene.blocks.map((b, i) => (
          <div key={i} className={`flex ${SPAN_CLASS[b.span]} ${mixed && !compact(b) ? "row-span-2" : ""} [&>section]:flex-1`}>
            <Block block={b} timeZone={timeZone} focus={false} />
          </div>
        ))}
      </div>
    );
  }

  return (
    <main className="relative flex h-dvh cursor-none flex-col overflow-hidden bg-black px-12 py-10 text-zinc-100 select-none">
      <style>{`
        @keyframes display-enter { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
        .display-enter { animation: display-enter 500ms ease-out both; }
        /* Small panels (the Pi's 1024x600 screen): every size here is rem-based,
           so shrinking the root font scales the whole display down together. */
        @media (max-height: 820px) { html { font-size: 13px; } }
        @media (max-height: 640px) { html { font-size: 11px; } }
      `}</style>

      {/* Faint glow, echoing the console's own background. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{ background: "radial-gradient(1100px 600px at 10% -10%, rgba(99,102,241,0.12), transparent 60%)" }}
      />

      <div key={scene.id} className="display-enter relative flex min-h-0 flex-1 flex-col">
        {!isHome && (scene.title || scene.subtitle || scene.expiresAt || scene.source === "auto" || scene.pinned || scene.lifecycle === "live") && (
          <header className="mb-8 flex items-end justify-between gap-8">
            <div className="min-w-0">
              {(scene.source === "auto" || scene.pinned || scene.lifecycle === "live") && (
                <p className="mb-2 flex items-center gap-4 text-sm font-medium uppercase tracking-[0.2em]">
                  {scene.source === "auto" && <span className="text-indigo-300/80">Amy · just now</span>}
                  {scene.lifecycle === "live" && (
                    <span className="flex items-center gap-2 text-emerald-300/80">
                      <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
                      Live
                    </span>
                  )}
                  {scene.pinned && <span className="text-zinc-400">Pinned</span>}
                </p>
              )}
              {scene.title && <h1 className="truncate text-5xl font-light tracking-tight text-zinc-50">{scene.title}</h1>}
              {scene.subtitle && (
                <p className="mt-2 truncate text-2xl font-light text-zinc-400">{scene.subtitle}</p>
              )}
            </div>
            {scene.expiresAt && <Countdown shownAt={scene.shownAt} expiresAt={scene.expiresAt} returnsTo={display.returnsTo} />}
          </header>
        )}
        {body}
      </div>

      <Notifications items={display.notifications} />

      {!connected && (
        <div className="absolute bottom-6 left-12 flex items-center gap-2 text-sm text-amber-400/80">
          <span className="h-2 w-2 animate-pulse rounded-full bg-amber-400" />
          Reconnecting to Amy…
        </div>
      )}
    </main>
  );
}
