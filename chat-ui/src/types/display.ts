// Mirrors event-bus's display/schema.ts + display/manager.ts's
// RenderedDisplay - hand-duplicated (separate builds, no shared package),
// same convention as the rest of chat-ui's event-bus types.

export type Tone = "neutral" | "good" | "warning" | "bad" | "accent";
export type StatusState = "ok" | "warn" | "down" | "idle";

interface Base {
  span: 1 | 2 | 3 | 4;
  // Live-bound: event-bus refills it on every render (display/sources.ts).
  source?: string;
}

export type DisplayBlock =
  | (Base & { type: "metric"; label: string; value: string; unit?: string; detail?: string; tone: Tone })
  | (Base & { type: "text"; title?: string; text: string })
  | (Base & { type: "list"; title?: string; ordered: boolean; items: { text: string; detail?: string; state?: StatusState }[] })
  | (Base & { type: "table"; title?: string; columns: string[]; rows: string[][] })
  | (Base & { type: "progress"; label: string; value: number; detail?: string; tone: Tone })
  | (Base & { type: "chart"; title?: string; chart: "bar" | "line"; labels: string[]; series: { name: string; values: number[] }[]; unit?: string; max?: number })
  | (Base & { type: "code"; title?: string; language?: string; code: string })
  | (Base & { type: "status"; title?: string; items: { name: string; state: StatusState; detail?: string }[] })
  | (Base & { type: "image"; url: string; caption?: string })
  | (Base & { type: "diagram"; title?: string; mermaid: string })
  | (Base & { type: "widget"; widget: "clock" | "weather" | "calendar" | "now_playing"; data?: unknown });

export interface DisplayNotification {
  id: string;
  title: string;
  body?: string;
  level: "info" | "success" | "warning" | "critical";
  createdAt: string;
  expiresAt: string;
}

export interface RenderedDisplay {
  version: number;
  renderedAt: string;
  timeZone: string;
  scene: {
    id: string;
    kind: "view" | "content";
    view?: string;
    title?: string;
    subtitle?: string;
    layout: "grid" | "focus" | "columns";
    blocks: DisplayBlock[];
    source: "user" | "auto" | "system";
    shownAt: string;
    expiresAt: string | null;
    pinned: boolean;
    lifecycle: "temporary" | "live" | "persistent";
  };
  returnsTo: string | null;
  notifications: DisplayNotification[];
}

export interface WeatherData {
  temperature: number;
  condition: string;
  icon: string;
  highTemp: number;
  lowTemp: number;
}
export interface CalendarItem {
  id: string;
  title: string;
  start: string;
  allDay: boolean;
  location?: string;
}
export interface NowPlaying {
  isPlaying: boolean;
  trackName: string | null;
  artistName: string | null;
  albumArt: string | null;
  deviceName: string | null;
  progressMs: number | null;
  durationMs: number | null;
}
