"use client";

import { useEffect, useState } from "react";
import type { CalendarItem, DisplayBlock, NowPlaying, StatusState, Tone, WeatherData } from "@/types/display";
import { Diagram } from "./Diagram";

// Block renderers for Amy's Display. Sized for reading across a room, not
// at arm's length - hence the large type. Everything here is presentational:
// all data arrives already resolved in the block (see event-bus's
// display/views.ts), the only client-side clock is the clock widget.

// Categorical series hues, dark-surface steps of the dataviz reference
// palette (slots 1-4, validated on #121216: all six checks pass). Charts
// cap at 4 series server-side, so the order never cycles.
const SERIES = ["#338ced", "#e76624", "#00a888", "#d28e05"];

// Status palette - reserved for state, never reused as a series color, and
// always paired with a glyph + word so it's never color alone.
const STATUS: Record<StatusState, { color: string; glyph: string; word: string }> = {
  ok: { color: "#0aac23", glyph: "●", word: "OK" },
  warn: { color: "#fbb315", glyph: "▲", word: "Warning" },
  down: { color: "#dc3c3d", glyph: "■", word: "Down" },
  idle: { color: "#71717a", glyph: "○", word: "Idle" },
};

const TONE_TEXT: Record<Tone, string> = {
  neutral: "text-zinc-50",
  accent: "text-indigo-300",
  good: "text-emerald-300",
  warning: "text-amber-300",
  bad: "text-rose-300",
};
const TONE_BAR: Record<Tone, string> = {
  neutral: "bg-zinc-300",
  accent: "bg-indigo-400",
  good: "bg-emerald-400",
  warning: "bg-amber-400",
  bad: "bg-rose-400",
};

function Card({ title, children, className = "" }: { title?: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={`flex min-h-0 flex-col rounded-3xl border border-white/[0.07] bg-[#121216]/80 p-6 backdrop-blur ${className}`}>
      {title && <h3 className="mb-4 text-sm font-medium uppercase tracking-[0.18em] text-zinc-400">{title}</h3>}
      {children}
    </section>
  );
}

function StatusMark({ state }: { state: StatusState }) {
  const s = STATUS[state];
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-sm font-medium" style={{ color: s.color }}>
      <span aria-hidden>{s.glyph}</span>
      <span className="sr-only">{s.word}</span>
    </span>
  );
}

function Chart({ block }: { block: Extract<DisplayBlock, { type: "chart" }> }) {
  const W = 640;
  const H = 260;
  const pad = { l: 44, r: block.series.length > 1 && block.chart === "line" ? 96 : 12, t: 12, b: 34 };
  const all = block.series.flatMap((s) => s.values);
  // A live history chart is empty for its first sample or two.
  if (!all.length) return <p className="text-lg text-zinc-500">Collecting data…</p>;
  const max = block.max ?? Math.max(0, ...all);
  const min = Math.min(0, ...all);
  const range = max - min || 1;
  const n = Math.max(...block.series.map((s) => s.values.length));
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const y = (v: number) => pad.t + ih - ((v - min) / range) * ih;
  const ticks = [min, min + range / 2, max];
  const fmt = (v: number) => (Math.abs(v) >= 1000 ? `${Math.round(v / 100) / 10}k` : String(Math.round(v * 10) / 10));
  // X labels: skip blanks, repeats, and any label that would touch the last
  // one drawn, so they never collide however many points there are.
  const xAt = (i: number) => (block.chart === "bar" ? pad.l + (iw / n) * (i + 0.5) : pad.l + (n > 1 ? (iw / (n - 1)) * i : iw / 2));
  const xLabels: { i: number; x: number; text: string }[] = [];
  block.labels.forEach((text, i) => {
    const x = xAt(i);
    const prev = xLabels[xLabels.length - 1];
    // ~7.5 units per character at fontSize 12, plus a 24-unit gap.
    const width = (t: string) => t.length * 7.5;
    if (!text || (prev && (prev.text === text || x - prev.x < (width(prev.text) + width(text)) / 2 + 24))) return;
    xLabels.push({ i, x, text });
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {block.series.length > 1 && (
        <div className="mb-3 flex flex-wrap gap-x-5 gap-y-1 text-sm text-zinc-300">
          {block.series.map((s, i) => (
            <span key={s.name} className="inline-flex items-center gap-2">
              <span className="h-2.5 w-2.5 rounded-sm" style={{ background: SERIES[i] }} />
              {s.name}
            </span>
          ))}
        </div>
      )}
      <svg viewBox={`0 0 ${W} ${H}`} className="h-full max-h-[42vh] w-full" role="img" aria-label={block.title ?? "chart"}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="rgba(255,255,255,0.08)" strokeWidth={1} />
            <text x={pad.l - 8} y={y(t) + 4} textAnchor="end" fontSize={12} fill="#a1a1aa">
              {fmt(t)}
            </text>
          </g>
        ))}
        {xLabels.map(({ i, x, text }) => (
          <text key={i} x={x} y={H - 10} textAnchor={x > W - pad.r - 30 ? "end" : x < pad.l + 30 ? "start" : "middle"} fontSize={12} fill="#a1a1aa">
            {text}
          </text>
        ))}
        {block.chart === "bar"
          ? block.series.map((s, si) => {
              const groupW = iw / n;
              // Thin marks: capped width, the group centered in its slot.
              const barW = Math.min(44, Math.max(2, (groupW * 0.7) / block.series.length - 2));
              const groupSpan = block.series.length * (barW + 2) - 2;
              return s.values.map((v, i) => {
                const x = pad.l + groupW * i + (groupW - groupSpan) / 2 + si * (barW + 2);
                const top = y(Math.max(v, 0));
                const h = Math.max(1, Math.abs(y(v) - y(0)));
                return (
                  <rect key={`${si}-${i}`} x={x} y={top} width={barW} height={h} rx={Math.min(4, barW / 2)} fill={SERIES[si]}>
                    <title>{`${s.name ? `${s.name} · ` : ""}${block.labels[i] ?? ""}: ${v}${block.unit ? ` ${block.unit}` : ""}`}</title>
                  </rect>
                );
              });
            })
          : block.series.map((s, si) => {
              const pts = s.values.map((v, i) => [pad.l + (n > 1 ? (iw / (n - 1)) * i : iw / 2), y(v)] as const);
              const last = pts[pts.length - 1];
              return (
                <g key={si}>
                  <polyline points={pts.map((p) => p.join(",")).join(" ")} fill="none" stroke={SERIES[si]} strokeWidth={2} strokeLinejoin="round" />
                  {pts.length <= 12 &&
                    pts.map((p, i) => (
                      <circle key={i} cx={p[0]} cy={p[1]} r={4} fill={SERIES[si]} stroke="#121216" strokeWidth={2}>
                        <title>{`${s.name ? `${s.name} · ` : ""}${block.labels[i] ?? ""}: ${s.values[i]}${block.unit ? ` ${block.unit}` : ""}`}</title>
                      </circle>
                    ))}
                  {block.series.length > 1 && last && (
                    <text x={last[0] + 8} y={last[1] + 4} fontSize={13} fill="#e4e4e7">
                      {s.name.length > 12 ? `${s.name.slice(0, 11)}…` : s.name}
                    </text>
                  )}
                </g>
              );
            })}
      </svg>
      {block.unit && <p className="mt-1 text-right text-xs text-zinc-500">{block.unit}</p>}
    </div>
  );
}

function formatTime(iso: string, timeZone: string) {
  return new Date(iso).toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
}

function dayLabel(iso: string, allDay: boolean, timeZone: string) {
  const key = (d: Date) => d.toLocaleDateString("en-CA", { timeZone });
  const now = new Date();
  const target = allDay ? iso.slice(0, 10) : key(new Date(iso));
  if (target === key(now)) return "Today";
  if (target === key(new Date(now.getTime() + 86400000))) return "Tomorrow";
  const d = allDay ? new Date(`${iso.slice(0, 10)}T12:00:00Z`) : new Date(iso);
  return d.toLocaleDateString("en-US", { timeZone: allDay ? "UTC" : timeZone, weekday: "long" });
}

export function Clock({ timeZone, big }: { timeZone: string; big: boolean }) {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    // First tick deferred (not set synchronously) - the clock renders
    // client-only, so server and client markup never disagree on the time.
    const first = setTimeout(() => setNow(new Date()), 0);
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, []);
  if (!now) return null;
  const time = now.toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
  const [hm, ampm] = time.split(" ");
  return (
    <div className="flex h-full flex-col justify-center">
      <p className={`font-extralight leading-none tracking-tight text-zinc-50 tabular-nums ${big ? "text-[14rem]" : "text-8xl"}`}>
        {hm}
        <span className="ml-3 text-3xl font-light text-zinc-500">{ampm}</span>
      </p>
      <p className={`mt-4 font-light text-zinc-400 ${big ? "text-4xl" : "text-2xl"}`}>
        {now.toLocaleDateString("en-US", { timeZone, weekday: "long", month: "long", day: "numeric" })}
      </p>
    </div>
  );
}

export function Weather({ data }: { data: WeatherData | null | undefined }) {
  if (!data) return <p className="text-lg text-zinc-500">Weather unavailable</p>;
  return (
    <div className="flex h-full items-center gap-6">
      <span className="text-8xl leading-none" aria-hidden>
        {data.icon}
      </span>
      <div>
        <p className="text-7xl font-extralight leading-none text-zinc-50 tabular-nums">{data.temperature}°</p>
        <p className="mt-2 text-xl text-zinc-300">{data.condition}</p>
        <p className="mt-1 text-lg text-zinc-500 tabular-nums">
          H {data.highTemp}° · L {data.lowTemp}°
        </p>
      </div>
    </div>
  );
}

export function Calendar({ data, timeZone }: { data: CalendarItem[] | undefined; timeZone: string }) {
  if (!data?.length) return <p className="text-xl font-light text-zinc-500">Nothing coming up.</p>;
  return (
    <ul className="space-y-4">
      {data.slice(0, 4).map((e) => (
        <li key={e.id} className="flex items-baseline gap-4">
          <span className="w-32 shrink-0 text-base text-zinc-500 tabular-nums">
            {dayLabel(e.start, e.allDay, timeZone)}
            {!e.allDay && <span className="block text-zinc-400">{formatTime(e.start, timeZone)}</span>}
          </span>
          <span className="min-w-0 truncate text-2xl font-light text-zinc-100">{e.title}</span>
        </li>
      ))}
    </ul>
  );
}

export function Music({ data }: { data: NowPlaying | null | undefined }) {
  if (!data || !data.trackName) return <p className="text-xl font-light text-zinc-500">Nothing playing.</p>;
  const pct = data.progressMs && data.durationMs ? Math.min(100, (data.progressMs / data.durationMs) * 100) : 0;
  return (
    <div className="flex h-full items-center gap-5">
      {data.albumArt && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={data.albumArt} alt="" className="h-24 w-24 shrink-0 rounded-2xl object-cover" />
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-2xl text-zinc-50">{data.trackName}</p>
        <p className="truncate text-lg text-zinc-400">{data.artistName}</p>
        <div className="mt-3 h-1 overflow-hidden rounded-full bg-white/10">
          <div className="h-full rounded-full bg-zinc-300" style={{ width: `${pct}%` }} />
        </div>
        <p className="mt-2 text-sm text-zinc-500">{data.isPlaying ? "Playing" : "Paused"}{data.deviceName ? ` · ${data.deviceName}` : ""}</p>
      </div>
    </div>
  );
}

export function Block({ block, timeZone, focus }: { block: DisplayBlock; timeZone: string; focus: boolean }) {
  switch (block.type) {
    case "metric":
      return (
        <Card>
          <p className="text-sm font-medium uppercase tracking-[0.18em] text-zinc-400">{block.label}</p>
          <p
            className={`mt-3 whitespace-nowrap font-light leading-none tabular-nums ${
              focus ? "text-[9rem]" : block.value.length > 8 ? "text-4xl" : block.value.length > 5 ? "text-5xl" : "text-7xl"
            } ${TONE_TEXT[block.tone]}`}
          >
            {block.value}
            {block.unit && <span className="ml-2 text-2xl text-zinc-500">{block.unit}</span>}
          </p>
          {block.detail && <p className="mt-3 text-lg text-zinc-400">{block.detail}</p>}
        </Card>
      );
    case "text":
      return (
        <Card title={block.title}>
          <p className={`whitespace-pre-line font-light leading-relaxed text-zinc-100 ${focus ? "text-3xl" : "text-2xl"}`}>{block.text}</p>
        </Card>
      );
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      return (
        <Card title={block.title}>
          <Tag className="space-y-3">
            {block.items.map((item, i) => (
              <li key={i} className="flex items-baseline gap-3">
                {item.state ? (
                  <StatusMark state={item.state} />
                ) : (
                  <span className="w-5 shrink-0 text-zinc-500 tabular-nums">{block.ordered ? `${i + 1}.` : "•"}</span>
                )}
                <span className="min-w-0">
                  <span className="text-2xl font-light text-zinc-100">{item.text}</span>
                  {item.detail && <span className="block text-base text-zinc-500">{item.detail}</span>}
                </span>
              </li>
            ))}
          </Tag>
        </Card>
      );
    }
    case "table":
      return (
        <Card title={block.title}>
          <div className="min-h-0 overflow-hidden">
            <table className="w-full text-left text-xl">
              {block.columns.length > 0 && (
                <thead>
                  <tr className="border-b border-white/10 text-sm uppercase tracking-[0.14em] text-zinc-500">
                    {block.columns.map((c, i) => (
                      <th key={i} className="pb-3 pr-6 font-medium">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
              )}
              <tbody>
                {block.rows.map((row, i) => (
                  <tr key={i} className="border-b border-white/[0.05] last:border-0">
                    {row.map((cell, j) => (
                      <td key={j} className={`py-3 pr-6 font-light tabular-nums ${j === 0 ? "text-zinc-100" : "text-zinc-300"}`}>
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      );
    case "progress":
      return (
        <Card>
          <div className="flex items-baseline justify-between gap-4">
            <p className="text-2xl font-light text-zinc-100">{block.label}</p>
            <p className="text-3xl font-light text-zinc-50 tabular-nums">{block.value}%</p>
          </div>
          <div className="mt-4 h-3 overflow-hidden rounded-full bg-white/10">
            <div className={`h-full rounded-full transition-[width] duration-700 ${TONE_BAR[block.tone]}`} style={{ width: `${block.value}%` }} />
          </div>
          {block.detail && <p className="mt-3 text-base text-zinc-400">{block.detail}</p>}
        </Card>
      );
    case "chart":
      return (
        <Card title={block.title}>
          <Chart block={block} />
        </Card>
      );
    case "code":
      return (
        <Card title={block.title ?? block.language}>
          <pre className="min-h-0 overflow-hidden whitespace-pre-wrap break-words font-mono text-base leading-relaxed text-zinc-200">{block.code}</pre>
        </Card>
      );
    case "status":
      return (
        <Card title={block.title}>
          <ul className="grid grid-cols-2 gap-x-6 gap-y-3">
            {block.items.map((item) => (
              <li key={item.name} className="flex items-baseline gap-3">
                <StatusMark state={item.state} />
                <span className="min-w-0">
                  <span className="text-xl text-zinc-100">{item.name}</span>
                  <span className="ml-2 text-base text-zinc-500">{item.detail ?? STATUS[item.state].word}</span>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      );
    case "image":
      return (
        <Card>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={block.url} alt={block.caption ?? ""} className="min-h-0 w-full flex-1 rounded-2xl object-contain" />
          {block.caption && <p className="mt-3 text-lg text-zinc-400">{block.caption}</p>}
        </Card>
      );
    case "diagram":
      return (
        <Card title={block.title}>
          <Diagram source={block.mermaid} />
        </Card>
      );
    case "widget":
      return (
        <Card className="justify-center">
          {block.widget === "clock" && <Clock timeZone={timeZone} big={focus} />}
          {block.widget === "weather" && <Weather data={block.data as WeatherData | null} />}
          {block.widget === "calendar" && <Calendar data={block.data as CalendarItem[] | undefined} timeZone={timeZone} />}
          {block.widget === "now_playing" && <Music data={block.data as NowPlaying | null} />}
        </Card>
      );
  }
}

// Compact, card-less reading for the ambient home screen's indicator strip.
export function Indicator({ block }: { block: Extract<DisplayBlock, { type: "metric" }> }) {
  return (
    <div className="min-w-0">
      <p className="text-xs font-medium uppercase tracking-[0.2em] text-zinc-500">{block.label}</p>
      <p className={`mt-1 truncate text-3xl font-light tabular-nums ${block.tone === "neutral" ? "text-zinc-200" : TONE_TEXT[block.tone]}`}>
        {block.value}
        {block.unit && <span className="ml-1 text-base text-zinc-500">{block.unit}</span>}
      </p>
    </div>
  );
}
