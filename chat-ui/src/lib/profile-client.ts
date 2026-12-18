// Server-side only, same "no client-side secrets/URLs" shape as
// growth-client.ts/knowledge-engine-client.ts - agent-service is internal-
// only (no published port on the host), so this only ever runs from a
// Next.js API route. Reuses the exact db.get_persona_system_prompt/
// honcho_client.get_user_card lookups agent-service's own system-prompt
// assembly already relies on (profile_routes.py - ported from
// chat-orchestrator, now retired, see docs/chat-orchestrator.md), rather
// than re-implemented here.
import { agentServiceHeaders } from "./agent-service-auth";

const AGENT_SERVICE_URL = process.env.AGENT_SERVICE_URL ?? "http://agent-service:3010";

export async function getPersona(): Promise<string | null> {
  const res = await fetch(`${AGENT_SERVICE_URL}/persona`, { cache: "no-store", headers: agentServiceHeaders() });
  if (!res.ok) {
    throw new Error(`agent-service /persona failed with ${res.status}`);
  }
  const data = (await res.json()) as { systemPrompt: string | null };
  return data.systemPrompt;
}

export interface UserProfile {
  userCard: string[];
  userCardForAmy: string[];
}

export async function getUserProfile(userId: string): Promise<UserProfile> {
  const url = new URL(`${AGENT_SERVICE_URL}/user-profile`);
  url.searchParams.set("user_id", userId);
  // The verified principal goes in X-Amy-Principal; user_id stays for
  // compatibility (agent-service prefers the verified header).
  const res = await fetch(url, { cache: "no-store", headers: agentServiceHeaders(userId) });
  if (!res.ok) {
    throw new Error(`agent-service /user-profile failed with ${res.status}`);
  }
  return (await res.json()) as UserProfile;
}
