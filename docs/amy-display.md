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

## Live test log and known issues (2026-12-08)

The plan's example conversation was run through Amy (agent-service
`/webhook`, user `test`, model qwen3.5:9b), with a screenshot from the Pi
after each message.

| Message | Result |
|---|---|
| "Amy, show me the current status of my PC on the display." | Worked first try: `display_show {view: "system"}` |
| "Add GPU temperature and VRAM usage." | Worked after fixes 1–3: Amy said both were already on screen. One call was rejected first, see issue 2 |
| "Keep this up while I work." | Worked after fixes 4–6: pinned, but only on a retry |
| "Clear the display." | Worked on a retry, after fix 5 caught a claim made without a tool call |
| "Show me the architecture of Amy on the screen as a diagram." | **Failed**: Amy said she'd compose it and never called a tool |

### Failures found, and what was changed

1. **Follow-ups with no display noun ran no tools.** "Add GPU temperature
   and VRAM usage." was routed to the display tools, but with
   `multiTurn=false`. The reply promised an update that never happened.
   Fixed: any turn routed to the display tools runs the tool-capable call
   (`respond.py`).
2. **Editing a ready-made view was refused.** `display_update` only
   edited composed content, so "add X" over the system view failed. Fixed:
   updating a view turns it into an editable copy that stays live, and
   anything already on screen isn't added twice. Unbound metrics labelled
   like a known reading ("VRAM Usage") are bound to it, including when the
   model uses `caption` or `name` instead of `label`.
3. **Amy described things that aren't on screen.** She said the system
   view tracks CPU usage, but it has no CPU card. Fixed: `display_show`,
   `display_update` and `display_status` results list the components
   actually on screen.
4. **"Keep this up while I work" wasn't routed to the display at all**
   (no group). Fixed: `DISPLAY_FOLLOWUP_INTENT` (keep/leave it up, pin it,
   take it down, clear it) forces the display tools, but only when the
   recent conversation was about the display.
5. **Display claims without a tool call.** Even once routed, the model
   answered "The screen is now pinned", "I've kept displaying…" and
   "I'm displaying it continuously" without calling a tool, and the
   existing "I've done X" check missed each one. Fixed: on display turns,
   a reply claiming the screen was pinned, cleared or kept up, with no
   display-changing tool called, counts as a false claim. A plain "X is
   showing" counts only when no display tool was called at all, so
   describing the screen after `display_status` is fine. The existing
   false-claim retry then runs once.
6. **The pin request was still unreliable.** Added
   `has_unaddressed_pin_request`: an explicit keep-it-up/pin request where
   `display_pin` wasn't called retries once with a nudge naming the tool.
7. **Chart time labels overlapped** on the Pi ("5:35 PM5:36 PM"). Fixed:
   labels are spaced by their estimated text width.

### Still open (future actions)

- **Diagrams from scratch fail.** For "Show me the architecture of Amy",
  Amy narrates ("Let me compose this…") and never calls `display_show`.
  A promise of a future action isn't something the false-claim checks
  look for. Writing a whole Mermaid diagram is the hardest job for a 9B
  model, and Amy has no factual source for her own architecture. Next: a
  ready-made `architecture` view (a maintained diagram, so nothing is
  made up), and possibly a "promised display action, no tool called"
  retry, as with the pin request.
- **Many display actions only work on a retry.** Pinning and clearing
  usually succeed on the second attempt, which adds a full model call of
  delay. Measure how often the retries fire (they're recorded as
  `safety_net_failure` observations, or `kind: retry` in the trace), then
  try tightening the tool descriptions and the display part of the
  classifier wording before adding more pattern rules.
- **Components sent as a JSON string get rejected.** Amy once sent
  `add_components` as text instead of a list, and the tool rejected it
  (she retried correctly). Next: let the skills-mcp tool schemas accept
  JSON-encoded lists. event-bus already accepts them; only the zod
  layer rejects them.
- **The stale opener is joined to the real answer.** A `multiTurn` turn
  first sends an opener ("I'll start fresh with a custom screen…"), then
  the real answer, which can contradict it. This happens on the general
  agent-service path, not just the display.
- **A stray `</think>` tag** leaked into one reply. This is a general
  agent-service output-cleaning issue.
- **Answers from chat history:** asking the same thing twice in a session
  got an answer from history with no tool call, repeating the earlier
  "CPU" mistake. Display questions should always check `display_status`.
- **Missing sources:** agent-service logs ("show me the latest logs") and
  host CPU/RAM have no live source yet. Logs would need read-only Docker
  access, and CPU/RAM would need a host-side metrics agent.
- **Calendar:** "Coming up" is empty until the Google Calendar
  `invalid_grant` sign-in is fixed (this predates the display).
- **GPU history resets on every event-bus restart**, because it's kept in
  memory only. That's acceptable for now.
- **Retry-path test coverage:** `test_run_turn_streaming.py::test_text_reaches_the_client_before_the_attempt_finishes`
  fails on origin/main too, and is unrelated to this work.
