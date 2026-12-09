// Caller authentication for /memory/*. Who is calling - and what that
// caller may claim - comes from a server-side token, never from the
// request body. A model can choose any JSON it likes; it can't choose its
// caller's token.
//
// MEMORY_API_TOKENS="agent-service:<secret>,knowledge-engine:<secret>"
// Unset/empty => the /memory API is disabled (fails closed with 503).

import { timingSafeEqual } from "node:crypto";
import type { SourceType } from "./proposal.js";

export interface CallerPolicy {
  // Source types this caller may submit at all.
  sources: readonly SourceType[];
  // May assert which user it acts for (X-Amy-User-Id). Only services that
  // themselves authenticate the end user get this.
  actForUsers: boolean;
  // A human-facing, logged-in UI: its human_correction is authoritative by
  // virtue of the caller (the person clicked "correct this"), not by
  // pointing at a chat message.
  humanUi: boolean;
}

// Deliberately small and explicit. Adding a caller is a code change that
// gets reviewed, not an env var.
export const CALLER_POLICIES: Record<string, CallerPolicy> = {
  // Chat + Growth both run inside agent-service. human_correction from it
  // must still be backed by a verified user-authored message.
  "agent-service": {
    sources: ["conversation", "human_correction", "tool_observation", "model_inference"],
    actForUsers: true,
    humanUi: false,
  },
  "knowledge-engine": { sources: ["document", "external", "model_inference"], actForUsers: false, humanUi: false },
  // chat-ui's logged-in Amy Lab (a future "correct this fact" action).
  "chat-ui": { sources: ["human_correction"], actForUsers: true, humanUi: true },
};

export interface Caller {
  name: string;
  policy: CallerPolicy;
}

export function parseTokens(raw: string | undefined): Map<string, string> {
  const tokens = new Map<string, string>(); // secret -> caller name
  for (const part of (raw ?? "").split(",")) {
    const idx = part.indexOf(":");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const secret = part.slice(idx + 1).trim();
    if (!CALLER_POLICIES[name]) {
      console.warn(`MEMORY_API_TOKENS: ignoring token for unknown caller '${name}'`);
      continue;
    }
    if (secret.length < 16) {
      console.warn(`MEMORY_API_TOKENS: ignoring token for '${name}' (shorter than 16 chars)`);
      continue;
    }
    tokens.set(secret, name);
  }
  return tokens;
}

export function authenticate(tokens: Map<string, string>, authorization: string | undefined): Caller | null {
  const m = /^Bearer\s+(.+)$/i.exec(authorization ?? "");
  if (!m) return null;
  const presented = Buffer.from(m[1].trim());
  for (const [secret, name] of tokens) {
    const expected = Buffer.from(secret);
    if (expected.length === presented.length && timingSafeEqual(expected, presented)) {
      return { name, policy: CALLER_POLICIES[name] };
    }
  }
  return null;
}

// Caller -> user AUTHORIZATION (authentication above only says who the
// caller is). A caller allowed to act for users may act ONLY for users on
// this explicit allow-list, so an authenticated service can't attribute
// facts to an arbitrary user id. Amy is single-user today: one entry.
//   MEMORY_ACTING_USERS="admin"     (empty => no caller may act for anyone)
// Deliberately not a per-caller/per-tenant ACL framework.
export function parseActingUsers(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map((u) => u.trim()).filter(Boolean));
}
