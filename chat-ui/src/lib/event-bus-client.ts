import type { EventBusEvent, Goal, HomeActivityItem, HomeSummary, TaskContext, TaskContextActivity } from "@/types/chat";

// Server-side only, same "no client-side secrets/URLs" shape as
// honcho-client.ts - event-bus is internal-only (no published port), so
// this only ever runs from a Next.js API route, never the browser.
const EVENT_BUS_URL = process.env.EVENT_BUS_URL ?? "http://event-bus:3004";

export async function listRecentEvents(
  limit = 50,
  source?: string,
  type?: string,
  originSessionId?: string,
): Promise<EventBusEvent[]> {
  const url = new URL(`${EVENT_BUS_URL}/events`);
  url.searchParams.set("limit", String(limit));
  if (source) url.searchParams.set("source", source);
  if (type) url.searchParams.set("type", type);
  if (originSessionId) url.searchParams.set("originSessionId", originSessionId);

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`event-bus /events failed with ${res.status}`);
  }
  const data = (await res.json()) as { events: EventBusEvent[] };
  return data.events;
}

export async function postEvent(input: {
  source: string;
  type: string;
  payload?: Record<string, unknown>;
  originSessionId?: string;
}): Promise<void> {
  const res = await fetch(`${EVENT_BUS_URL}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    throw new Error(`event-bus POST /events failed with ${res.status}`);
  }
}

export async function getHomeSummary(): Promise<HomeSummary> {
  const res = await fetch(`${EVENT_BUS_URL}/home-summary`, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`event-bus /home-summary failed with ${res.status}`);
  }
  return res.json();
}

// Home dashboard's curated "what happened" feed - see event-bus's
// activity.ts for what qualifies. Distinct from listRecentEvents above,
// which is the unscoped firehose Chat's debug sidebar uses.
export async function getHomeActivity(limit = 20): Promise<HomeActivityItem[]> {
  const url = new URL(`${EVENT_BUS_URL}/home-activity`);
  url.searchParams.set("limit", String(limit));
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`event-bus /home-activity failed with ${res.status}`);
  }
  const data = (await res.json()) as { items: HomeActivityItem[] };
  return data.items;
}

// The task detail page's full, granular activity trail for one task_context.
export async function getTaskContextActivity(taskContextId: string | number): Promise<TaskContextActivity | undefined> {
  const res = await fetch(`${EVENT_BUS_URL}/task-contexts/${taskContextId}/activity`, { cache: "no-store" });
  if (res.status === 404) return undefined;
  if (!res.ok) {
    throw new Error(`event-bus /task-contexts/${taskContextId}/activity failed with ${res.status}`);
  }
  return res.json();
}

// Home dashboard's editable todos list - a task_context the user typed in
// directly rather than one Amy created while working (see
// postgres/init/19-add-task-context-source.sql's `source` column).
export async function createTodo(objective: string): Promise<TaskContext> {
  const res = await fetch(`${EVENT_BUS_URL}/task-contexts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ objective, source: "user" }),
  });
  if (!res.ok) {
    throw new Error(`event-bus POST /task-contexts failed with ${res.status}`);
  }
  return res.json();
}

export async function updateTodo(
  id: number,
  fields: Partial<Pick<TaskContext, "objective" | "status">>,
): Promise<TaskContext> {
  const res = await fetch(`${EVENT_BUS_URL}/task-contexts/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  });
  if (!res.ok) {
    throw new Error(`event-bus PATCH /task-contexts/${id} failed with ${res.status}`);
  }
  return res.json();
}

export interface LearningModeState {
  enabled: boolean;
  session_id: string | null;
  started_at: string | null;
  updated_at: string;
}

// Amy Lab / chat header toggle (see docs/learning-mode.md) - a direct UI
// control alongside the chat-invoked learning_mode_control tool, so the
// mode doesn't depend on the classifier correctly routing phrasing every
// time. sessionId is required to enable (event-bus rejects enabling without
// one - it's where proactive updates get posted), optional to disable.
export async function getLearningModeStatus(): Promise<LearningModeState> {
  const res = await fetch(`${EVENT_BUS_URL}/learning-mode/status`, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`event-bus /learning-mode/status failed with ${res.status}`);
  }
  return res.json();
}

export async function setLearningMode(enabled: boolean, sessionId?: string): Promise<LearningModeState> {
  const res = await fetch(`${EVENT_BUS_URL}/learning-mode/toggle`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled, sessionId }),
  });
  if (!res.ok) {
    throw new Error(`event-bus POST /learning-mode/toggle failed with ${res.status}`);
  }
  return res.json();
}

export async function updateGoal(
  id: number,
  fields: Partial<Pick<Goal, "title" | "description" | "status">>,
): Promise<Goal> {
  const res = await fetch(`${EVENT_BUS_URL}/goals/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  });
  if (!res.ok) {
    throw new Error(`event-bus PATCH /goals/${id} failed with ${res.status}`);
  }
  return res.json();
}
