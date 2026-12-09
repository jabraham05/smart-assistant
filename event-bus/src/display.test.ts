import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeBlocks, normalizeScene, SceneValidationError, type Block } from "./display/schema.js";
import { resolveLiveBlocks, type GpuMonitor } from "./display/sources.js";
import {
  applyCommand,
  AUTO_SCENE_COOLDOWN_MS,
  currentScene,
  expire,
  initialState,
  reviveState,
  type DisplayState,
} from "./display/state.js";
import { commandForEvent, healthTransitions } from "./display/contextual.js";
import { parseCommand } from "./display/routes.js";
import type { Config } from "./config.js";

const t0 = new Date("2026-12-08T12:00:00Z");
const at = (ms: number) => new Date(t0.getTime() + ms);
const config = { displayTimeZone: "America/Los_Angeles" } as Config;

function run(state: DisplayState, cmd: Parameters<typeof applyCommand>[1], now = t0) {
  return applyCommand(state, cmd, now);
}

const metric = { type: "metric", label: "Open tasks", value: 12 };

test("normalizeScene coerces near-misses from a small model", () => {
  const { content, warnings } = normalizeScene({
    title: "Smart Assistant",
    blocks: JSON.stringify([
      { type: "stat", label: "Status", value: "Active", tone: "GOOD" },
      { type: "list", items: ["Research queue processing", "Learning Mode enabled"] },
      { type: "progress", label: "Done", value: "0.75" },
      { type: "table", rows: [{ name: "a", count: 1 }] },
      { type: "chart", labels: ["Mon", "Tue"], values: ["3", 5] },
      { type: "image", url: "javascript:alert(1)" },
      { type: "mystery", text: "kept as text" },
    ]),
  });
  assert.equal(content.title, "Smart Assistant");
  assert.equal(content.layout, "grid");
  assert.deepEqual(
    content.blocks.map((b) => b.type),
    ["metric", "list", "progress", "table", "chart", "text"],
  );
  const [m, l, p, tbl, c] = content.blocks;
  assert.equal(m.type === "metric" && m.tone, "good");
  assert.equal(l.type === "list" && l.items[1].text, "Learning Mode enabled");
  assert.equal(p.type === "progress" && p.value, 75);
  assert.deepEqual(tbl.type === "table" && tbl.columns, ["name", "count"]);
  assert.deepEqual(c.type === "chart" && c.series[0].values, [3, 5]);
  assert.ok(warnings.some((w) => w.includes("image")));
  assert.ok(warnings.some((w) => w.includes("mystery")));
});

test("normalizeScene rejects a scene with nothing renderable", () => {
  assert.throws(() => normalizeScene({ blocks: [{ type: "metric" }] }), SceneValidationError);
});

test("persistent content replaces the base; temporary content overlays and expires back", () => {
  let s = initialState(t0);
  s = run(s, { action: "show_content", source: "user", title: "Project", blocks: [metric] }).state;
  assert.equal(currentScene(s).content?.title, "Project");
  assert.equal(s.overlay, null);

  const tmp = run(s, { action: "show_view", source: "user", view: "system", durationSeconds: 60 });
  assert.match(tmp.outcome.message, /then going back to "Project"/);
  s = tmp.state;
  assert.equal(currentScene(s).view, "system");

  s = expire(s, at(61_000));
  assert.equal(currentScene(s).content?.title, "Project");
});

test("set_duration promotes a temporary scene, or times out a persistent one", () => {
  let s = run(initialState(t0), { action: "show_view", source: "user", view: "agenda", durationSeconds: 30 }).state;
  s = run(s, { action: "set_duration", source: "user", durationSeconds: null }).state;
  assert.equal(s.overlay, null);
  assert.equal(s.base.view, "agenda");
  assert.equal(s.base.expiresAt, null);

  s = run(s, { action: "set_duration", source: "user", durationSeconds: 120 }).state;
  assert.equal(s.overlay?.view, "agenda");
  assert.equal(s.base.view, "home");
  assert.equal(currentScene(expire(s, at(121_000))).view, "home");
});

test("update_content edits custom content but refuses on a view", () => {
  let s = run(initialState(t0), { action: "show_content", source: "user", title: "A", blocks: [metric] }).state;
  const r = run(s, { action: "update_content", source: "user", appendBlocks: [{ type: "text", text: "more" }], title: "B" });
  assert.ok(r.outcome.ok);
  s = r.state;
  assert.equal(currentScene(s).content?.title, "B");
  assert.equal(currentScene(s).content?.blocks.length, 2);

  s = run(s, { action: "show_view", source: "user", view: "system" }).state;
  const refused = run(s, { action: "update_content", source: "user", blocks: [metric] });
  assert.equal(refused.outcome.ok, false);
});

test("automatic scenes never replace something the user asked for - downgraded to a notification", () => {
  let s = run(initialState(t0), { action: "show_view", source: "user", view: "projects" }).state;
  const r = run(s, { action: "show_content", source: "auto", title: "Research: X", blocks: [{ type: "text", text: "found" }] });
  assert.equal(r.outcome.downgraded, "notification");
  assert.equal(currentScene(r.state).view, "projects");
  assert.equal(r.state.notifications[0].title, "Research: X");
});

test("automatic scenes take over home, are always temporary, and are rate-limited", () => {
  let s = initialState(t0);
  const first = run(s, { action: "show_view", source: "auto", view: "activity" });
  assert.ok(first.outcome.ok);
  assert.ok(first.state.overlay?.expiresAt, "auto scene must expire");
  s = first.state;

  // A second automatic change inside the cooldown is downgraded.
  const second = run(s, { action: "show_content", source: "auto", title: "R", blocks: [metric] }, at(30_000));
  assert.equal(second.outcome.downgraded, "notification");
  assert.equal(currentScene(second.state).view, "activity");

  // After the cooldown it may replace another automatic scene.
  const third = run(s, { action: "show_content", source: "auto", title: "R", blocks: [metric] }, at(AUTO_SCENE_COOLDOWN_MS + 1));
  assert.equal(currentScene(third.state).content?.title, "R");
});

test("automatic producers can't clear the screen", () => {
  const r = run(initialState(t0), { action: "clear_display", source: "auto" });
  assert.equal(r.outcome.ok, false);
});

test("automatic notifications are deduplicated by key and capped", () => {
  let s = initialState(t0);
  const n = { action: "show_notification" as const, source: "auto" as const, title: "Graph is offline", key: "down:Graph" };
  s = run(s, n).state;
  const dup = run(s, n, at(60_000));
  assert.equal(dup.outcome.downgraded, "dropped");
  for (let i = 0; i < 5; i++) s = run(s, { action: "show_notification", source: "user", title: `n${i}` }).state;
  assert.equal(s.notifications.length, 3);
  assert.equal(expire(s, at(60 * 60 * 1000)).notifications.length, 0);
});

test("clear_display returns home and drops notifications", () => {
  let s = run(initialState(t0), { action: "show_content", source: "user", blocks: [metric], durationSeconds: 600 }).state;
  s = run(s, { action: "show_notification", source: "user", title: "x" }).state;
  s = run(s, { action: "clear_display", source: "user" }).state;
  assert.equal(currentScene(s).view, "home");
  assert.equal(s.notifications.length, 0);
});

test("reviveState survives garbage and drops an expired overlay", () => {
  assert.equal(reviveState("nonsense", t0).base.view, "home");
  const s = run(initialState(t0), { action: "show_view", source: "user", view: "system", durationSeconds: 10 }).state;
  const revived = reviveState(JSON.parse(JSON.stringify(s)), at(20_000));
  assert.equal(revived.overlay, null);
});

test("parseCommand maps the tool's snake_case body", () => {
  assert.deepEqual(parseCommand({ action: "set_duration", duration_seconds: 0 }), {
    action: "set_duration",
    source: "user",
    durationSeconds: null,
  });
  assert.equal(typeof parseCommand({ action: "show_view" }), "string");
  assert.equal(typeof parseCommand({ action: "rm -rf" }), "string");
});

test("contextual rules: research results become a scene, coding outcomes a toast", () => {
  const research = commandForEvent({ source: "research", type: "research_completed", payload: { topic: "Pi kiosks", summary: "Use Chromium." } }, config);
  assert.equal(research?.action, "show_content");
  assert.equal(research?.source, "auto");

  const failed = commandForEvent({ source: "research", type: "research_completed", payload: { topic: "x", failed: true } }, config);
  assert.equal(failed?.action, "show_notification");

  const review = commandForEvent({ source: "coding_orchestrator", type: "task_needs_review", payload: { taskId: 4 } }, config);
  assert.equal(review?.action === "show_notification" && review.level, "warning");

  assert.equal(commandForEvent({ source: "discord", type: "dm_received", payload: {} }, config), null);
});

test("health watcher announces a service only after consecutive failures, and its recovery", () => {
  const watch = { failures: {} as Record<string, number>, announcedDown: new Set<string>() };
  assert.equal(healthTransitions([{ name: "Graph", state: "down" }], watch).length, 0);
  const down = healthTransitions([{ name: "Graph", state: "down" }], watch);
  assert.equal(down.length, 1);
  assert.equal(down[0].action === "show_content" && down[0].priority, "critical");
  assert.equal(healthTransitions([{ name: "Graph", state: "down" }], watch).length, 0);
  const up = healthTransitions([{ name: "Graph", state: "ok" }], watch);
  assert.equal(up[0].action === "show_notification" && up[0].title, "Graph is back online");
});

test("pinned views are never replaced automatically - not even by a critical alert", () => {
  let s = run(initialState(t0), { action: "show_content", source: "user", title: "Monitor", blocks: [metric] }).state;
  s = run(s, { action: "pin", source: "user", pinned: true }).state;
  assert.equal(s.base.pinned, true);
  const critical = run(s, { action: "show_content", source: "auto", priority: "critical", title: "Graph is offline", blocks: [metric] });
  assert.equal(critical.outcome.downgraded, "notification");
  assert.equal(currentScene(critical.state).content?.title, "Monitor");
  assert.equal(critical.state.notifications[0].level, "critical");
  // An explicit request still takes control.
  const user = run(critical.state, { action: "show_view", source: "user", view: "system" });
  assert.equal(currentScene(user.state).view, "system");
});

test("a critical alert interrupts an unpinned user view and hands the screen back", () => {
  let s = run(initialState(t0), { action: "show_view", source: "user", view: "agenda", durationSeconds: 3600 }).state;
  const r = run(s, { action: "show_content", source: "auto", priority: "critical", title: "Graph is offline", blocks: [metric], durationSeconds: 60 });
  assert.ok(r.outcome.ok);
  s = r.state;
  assert.equal(currentScene(s).content?.title, "Graph is offline");
  assert.equal(currentScene(expire(s, at(61_000))).view, "agenda", "temporary user view restored after the alert");
});

test("task progress and results don't interrupt an unpinned user view", () => {
  const s = run(initialState(t0), { action: "show_view", source: "user", view: "projects" }).state;
  const r = run(s, { action: "show_view", source: "auto", priority: "task", view: "activity" });
  assert.equal(r.outcome.downgraded, "notification");
  assert.equal(currentScene(r.state).view, "projects");
});

test("pin promotes a temporary scene to persistent; show with pin pins directly", () => {
  let s = run(initialState(t0), { action: "show_view", source: "user", view: "system", durationSeconds: 60 }).state;
  s = run(s, { action: "pin", source: "user", pinned: true }).state;
  assert.equal(s.overlay, null);
  assert.equal(s.base.view, "system");
  assert.equal(s.base.expiresAt, null);
  assert.equal(currentScene(expire(s, at(120_000))).view, "system");
  s = run(s, { action: "pin", source: "user", pinned: false }).state;
  assert.equal(s.base.pinned, false);
  const direct = run(initialState(t0), { action: "show_view", source: "user", view: "agenda", pin: true });
  assert.equal(direct.state.base.pinned, true);
  assert.equal(run(initialState(t0), { action: "pin", source: "user", pinned: true }).outcome.ok, false);
});

test("update_content removes components by name and appends live ones", () => {
  let s = run(initialState(t0), {
    action: "show_content",
    source: "user",
    title: "PC",
    blocks: [{ type: "metric", label: "GPU", source: "gpu.utilization" }, { type: "metric", label: "CPU", value: 5 }],
  }).state;
  s = run(s, { action: "update_content", source: "user", removeBlocks: ["cpu"], appendBlocks: [{ type: "metric", source: "gpu.temperature" }] }).state;
  const blocks = currentScene(s).content!.blocks;
  assert.deepEqual(blocks.map((b) => b.source ?? (b as { label?: string }).label), ["gpu.utilization", "gpu.temperature"]);
});

test("components can be live-bound without a value; unknown sources are warned about", () => {
  const { content, warnings } = normalizeScene({
    blocks: [{ type: "metric", source: "gpu.vram" }, { type: "chart", source: "gpu.utilization_history" }, { type: "metric", label: "x", value: 1, source: "cpu.magic" }],
  });
  assert.equal(content.blocks[0].type === "metric" && content.blocks[0].value, "–");
  assert.equal(content.blocks[1].type, "chart");
  assert.equal(content.blocks[2].source, undefined);
  assert.ok(warnings.some((w) => w.includes("cpu.magic")));
});

test("diagrams: nodes/edges become Mermaid, unsafe directives are stripped", () => {
  const { content } = normalizeScene({
    blocks: [
      { type: "diagram", nodes: [{ id: "agent-service", label: "Agent" }, "event-bus"], edges: [{ from: "agent-service", to: "event-bus", label: "events" }] },
      { type: "diagram", mermaid: "```mermaid\nflowchart LR\n  A-->B\n  click A \"javascript:alert(1)\"\n%%{init: {'securityLevel':'loose'}}%%\n```" },
    ],
  });
  const [a, b] = content.blocks;
  assert.ok(a.type === "diagram" && a.mermaid.startsWith("flowchart LR") && a.mermaid.includes('agent_service["Agent"]') && a.mermaid.includes('|"events"|'));
  assert.ok(b.type === "diagram" && !/click|init|javascript/.test(b.mermaid) && b.mermaid.includes("A-->B"));
});

test("parseCommand: tool-style aliases, components, lifecycle and pin", () => {
  assert.deepEqual(
    parseCommand({ action: "show", components: [metric], lifecycle: "temporary" }),
    { action: "show_content", source: "user", title: undefined, subtitle: undefined, layout: undefined, blocks: [metric], durationSeconds: 300, pin: false, priority: undefined },
  );
  const view = parseCommand({ action: "show", view: "system", lifecycle: "pinned" });
  assert.ok(typeof view !== "string" && view.action === "show_view" && view.pin === true);
  const unpin = parseCommand({ action: "unpin" });
  assert.ok(typeof unpin !== "string" && unpin.action === "pin" && unpin.pinned === false);
});

test("resolveLiveBlocks fills bound components from live data", async () => {
  const gpu = {
    history: [
      { at: Date.now() - 10_000, name: "NVIDIA GeForce RTX 5070", utilization: 40, temperature: 50, vramUsedGb: 8, vramTotalGb: 12, powerW: 100, powerLimitW: 250 },
      { at: Date.now(), name: "NVIDIA GeForce RTX 5070", utilization: 76, temperature: 83, vramUsedGb: 9.2, vramTotalGb: 12, powerW: 180, powerLimitW: 250 },
    ],
  };
  (gpu as unknown as { latest: () => unknown }).latest = () => gpu.history[1];
  const blocks: Block[] = [
    { type: "metric", span: 1, label: "", value: "–", tone: "neutral", source: "gpu.utilization" },
    { type: "metric", span: 1, label: "", value: "–", tone: "neutral", source: "gpu.temperature" },
    { type: "metric", span: 1, label: "", value: "–", tone: "neutral", source: "gpu.vram" },
    { type: "progress", span: 1, label: "", value: 0, tone: "accent", source: "gpu.vram" },
    { type: "chart", span: 2, chart: "line", labels: [], series: [], source: "gpu.utilization_history" },
  ];
  const out = await resolveLiveBlocks(blocks, { config, sources: {} as never, gpu: gpu as unknown as GpuMonitor, now: new Date() });
  assert.equal(out[0].type === "metric" && `${out[0].label} ${out[0].value}${out[0].unit}`, "GPU 76%");
  assert.equal(out[1].type === "metric" && out[1].tone, "warning");
  assert.equal(out[2].type === "metric" && out[2].value, "9.2 / 12");
  assert.equal(out[3].type === "progress" && out[3].value, 77);
  assert.deepEqual(out[4].type === "chart" && out[4].series[0].values, [40, 76]);
});

test("update over a ready-made view edits a live copy; duplicates are skipped", () => {
  const systemBlocks: Block[] = [
    { type: "metric", span: 1, label: "GPU temp", value: "–", tone: "neutral", source: "gpu.temperature" },
    { type: "metric", span: 1, label: "VRAM", value: "–", tone: "neutral", source: "gpu.vram" },
  ];
  const s = run(initialState(t0), { action: "show_view", source: "user", view: "system" }).state;
  // Everything asked for is already there: no change, and Amy is told so.
  const dup = run(s, {
    action: "update_content",
    source: "user",
    fromView: { title: "System", layout: "grid", blocks: systemBlocks },
    appendBlocks: [{ type: "metric", label: "GPU Temperature", source: "gpu.temperature" }, { type: "metric", label: "VRAM Usage" }],
  });
  assert.ok(dup.outcome.ok);
  assert.equal(dup.state, s);
  assert.match(dup.outcome.message, /already on the system view/);
  // Something new: the view becomes editable content, still live.
  const added = run(s, {
    action: "update_content",
    source: "user",
    fromView: { title: "System", layout: "grid", blocks: systemBlocks },
    appendBlocks: [{ type: "metric", label: "GPU power", source: "gpu.power" }],
  });
  const scene = currentScene(added.state);
  assert.equal(scene.kind, "content");
  assert.equal(scene.content?.title, "System");
  assert.deepEqual(scene.content?.blocks.map((b) => b.source), ["gpu.temperature", "gpu.vram", "gpu.power"]);
});

test("a metric with a label but no value is bound to the matching live source", () => {
  const warnings: string[] = [];
  const [vram, temp, other] = normalizeBlocks(
    [{ type: "metric", label: "VRAM Usage" }, { type: "metric", label: "GPU Temperature" }, { type: "metric", label: "Mood" }],
    warnings,
  );
  assert.equal(vram.source, "gpu.vram");
  assert.equal(temp.source, "gpu.temperature");
  assert.equal(other, undefined);
});
