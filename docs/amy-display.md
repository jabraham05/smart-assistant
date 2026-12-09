# Amy's Display (V1)

Part of the [Smart Assistant](../README.md) project. Supersedes the widget
layout half of [`docs/smart-mirror-dashboard.md`](smart-mirror-dashboard.md).

The Raspberry Pi is an **AI-controlled ambient display**, not another chat
interface or a dashboard you navigate. You tell Amy what you want to see
from your phone or PC. Amy decides what to display, builds the view, and the
Pi renders it. The Pi is a thin client: a kiosk browser on one page, with
no input devices and no app code of its own.

```
 you (chat-ui / iOS / Discord)
        |
   agent-service ── 'dashboard' tool group (DISPLAY_INTENT regex forces it
        |           for explicit "on the screen/display" phrasing)
        v
 skills-mcp  display_show · display_update · display_clear
             display_pin · display_status · display_notify
        |
        v
 event-bus  Display Manager  (event-bus/src/display/) - no LLM
   schema.ts      component schema + lenient validation/coercion
   state.ts       pure state machine: priorities, pin, lifecycles, expiry
   sources.ts     live data sources + GPU history
   views.ts       ready-made views (home, system, activity, agenda, projects)
   contextual.ts  automatic updates (events + health/work watcher)
   manager.ts     persistence (events.display_state), live refresh, SSE
   routes.ts      GET /display/state|catalog|stream, POST /display/command
        |   ^
        |   └── gpu-metrics sidecar (nvidia-smi wrapper, GPU reservation)
        |  SSE (event: display, the fully resolved scene)
        v
 chat-ui  /api/display/stream (proxy)  →  /display (renderer, components/display/)
        |
        v
 Raspberry Pi (Debian trixie, labwc): Chromium kiosk
```

## The three display states

1. **Ambient home** (the default when nothing else is showing). Time and
   date, **Amy's connection status** ("Amy online" / "Reconnecting…", drawn
   by the screen itself), weather, and at-a-glance indicators (GPU, GPU
   temp, VRAM, services). Below those: what's coming up, now playing, and
   a line on what Amy is busy with.
2. **Requested view**: whatever you asked for. Either a ready-made live
   view, or a screen Amy composes from components.
3. **Active work**: when a coding task starts, Amy shows what she's working
   on and its progress (the `activity` view). Finished research appears as
   a result screen; coding outcomes appear as notifications.

## Amy's tools

| Tool | What it does |
|---|---|
| `display_show` | Show a ready-made `view`, or compose `components` (title, layout). `lifecycle`: persistent (default) / temporary (`duration_seconds`, default 5 min) / pinned |
| `display_update` | Change the composed screen: `add_components`, `remove` (by title/label), `replace_components`, retitle |
| `display_clear` | Back to ambient home; notifications dismissed |
| `display_pin` | Keep the current screen until you ask to change it (`pinned:false` unpins) |
| `display_status` | What's on screen: view/components, pinned/temporary/live, notifications, connected screens |
| `display_notify` | A toast over whatever is showing (`info`/`success`/`warning`/`critical`) |

There are six small tools instead of one multi-action tool because the
local model picks reliably by tool name, but not by an `action` enum. The
example conversation from the plan maps directly: "show me the current
status of my PC" → `display_show`, "add GPU temperature and VRAM usage" →
`display_update` adding `gpu.temperature`/`gpu.vram`-bound metrics, "keep
this up while I work" → `display_pin`.

## Components (no HTML or JS ever reaches the Pi)

`metric` (cards), `text` (headings and paragraphs), `list`, `table`,
`chart` (bar/line, up to 4 series, optional fixed `max`), `progress`,
`code` (code, logs, terminal output), `status` (health lights), `image`,
`diagram` (Mermaid text, or `nodes`/`edges` converted to Mermaid
server-side), and `widget` (live clock/weather/calendar/now playing).

Each component takes a `span` (1–4 grid columns). Layouts are `grid`
(when small cards and tall components mix, the tall ones span two rows
and the grid packs densely), `focus` (wide components use the full
width) and `columns` (side-by-side comparisons).

Validation in `schema.ts` is forgiving, because the caller is a small
model: string numbers, string lists, JSON-encoded arrays, `components`
instead of `blocks`, and unknown types that carry text are all coerced,
each with a warning. A scene is rejected only if nothing in it can render.

Diagram safety: Mermaid `click`, `%%{init}`, `javascript:` and `<script>`
lines are stripped server-side, and the renderer runs Mermaid with
`securityLevel: "strict"`.

## Live data

Any data component can set `source` instead of a fixed value. It is then
refilled on every render, and the scene re-renders every 10 s while it is
on screen. Identical frames aren't re-sent, so a quiet screen costs
nothing. Sources:

- **GPU:** `gpu.utilization`, `gpu.temperature`, `gpu.vram`, `gpu.power`,
  plus `gpu.{utilization,temperature,vram}_history` (the last 10 minutes,
  sampled every 10 s and kept in memory). These come from the
  **`gpu-metrics` sidecar**: a ~40-line Python wrapper around `nvidia-smi`
  with the same GPU reservation as ollama. event-bus can't run `nvidia-smi`
  itself because its image is Alpine/musl and the injected binary needs
  glibc. The sidecar never allocates VRAM.
- **Ollama:** `ollama.models` (table), `ollama.vram`.
- **Services:** `services` (status lights) and `services.up` ("8/8"). Any
  HTTP response counts as up.
- **Work:** `work.active`, `work.coding`, `work.research`,
  `research.queue`, `learning_mode`.
- **Projects:** `goals`, `tasks`, `activity.recent`.

Host CPU/RAM aren't offered: inside Docker Desktop, `/proc` describes the
WSL VM, not the PC. Docker logs aren't offered either, because event-bus
has no Docker socket access.

## Priorities and lifecycles (enforced in `state.ts`, not by the prompt)

| Priority | Event | Behaviour |
|---|---|---|
| 1 | Explicit user request | Always takes control, even over a pinned view |
| 2 | Critical alert (a service down for 2 polls in a row) | Interrupts anything **not pinned** for 5 min, then hands the screen back (an interrupted temporary view is restored). Over a pinned view it becomes a critical toast |
| 3 | Active task progress (coding task started) | Only if the screen is idle (home) or showing automatic content; otherwise a toast |
| 4 | Completed task (research result; coding outcome) | Same rule as 3 for the result view; coding outcomes are always toasts |
| 5 | Ambient home | Default when nothing else is active |

- **Lifecycles:** *temporary* (countdown, then back to what was there),
  *persistent* (until replaced), and *live* (persistent and keeps
  updating). *Pinned* is persistent and protected. Headers show
  `LIVE` / `PINNED` badges and the countdown.
- **Rate limits (code-enforced):** automatic scene changes at most once per
  2 minutes (critical alerts exempt), the same automatic toast at most once
  per 10 minutes, and at most 3 toasts on screen.
- **Automatic producers** can only show things; they never clear or edit.
- `DISPLAY_AUTO_ENABLED=false` turns off all automatic updates.

## Pi setup (done 2026-12-08 on `johna@192.168.87.41`)

- **Launcher:** `~/amy-display.sh` waits until Amy is reachable, then runs
  `chromium --ozone-platform-hint=auto --kiosk … http://192.168.87.35:3000/display?token=…`.
  It's mode 700 because it contains the token.
- **Autostart:** `~/.config/autostart/amy-display.desktop`. The old static
  dashboard entry was moved to `~/.config/autostart-disabled/`.
- **Screen blanking:** already disabled, and the desktop auto-logs in.
- **Reloads:** the page reloads itself whenever its live connection drops
  and comes back, which is what a chat-ui/event-bus redeploy causes, so new
  builds reach the Pi without touching it. It also reloads once a day.
- **Small screen:** it's 1024×600. All sizes are rem-based, and the root
  font shrinks on short screens.
- **If the PC's LAN IP changes:** edit `URL=` in `~/amy-display.sh`, or
  reserve 192.168.87.35 for the PC in the router.

`DISPLAY_ACCESS_TOKEN` (`.env`) is accepted only on `/display` and
`/api/display/{stream,state}`, which are read-only. It's swapped for an
httpOnly cookie on first load and is never a general login.

## Decisions

- **The Display Manager lives in event-bus, an existing backend.** It's
  not a new service, and it's not in agent-service. event-bus already
  receives every task/research/coding event (the input for active-work and
  result screens) and already owns the "is work running" queries. It runs
  no LLM, so display ticks are never starved by inference. agent-service is
  the live chat path; keeping the display there would couple screen uptime
  to chat restarts.
- **SSE instead of WebSocket.** Traffic is one-way (server → screen), it
  passes through a plain Next.js route handler, and `EventSource`
  reconnects on its own.
- **The renderer is in chat-ui, not a separate Pi app.** There's one
  renderer, deployed with the stack, and new components or views need no
  Pi changes.
- **Live-verified gap:** "Put the system monitoring view on the display"
  once classified correctly but came back `multiTurn=false`, so no tool ran
  and the reply claimed success. `respond.py`'s `DISPLAY_INTENT` now forces
  the tool group for explicit display phrasing
  (`tests/test_display_intent.py`).
- **Later (out of V1 scope):** scheduled displays, multiple Pis, touch,
  voice, and complex animations.
- `dashboard_control` stays registered in skills-mcp for the rollback path
  only; agent-service doesn't bind it.
