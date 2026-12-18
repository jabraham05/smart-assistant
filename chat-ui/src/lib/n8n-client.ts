import type { ChatRequest } from "@/types/chat";
import { agentServiceHeaders } from "./agent-service-auth";

// Server-side only: the n8n webhook URL never reaches the browser.
const N8N_WEBHOOK_URL = process.env.N8N_WEBHOOK_URL;

// Returns the raw streaming response from n8n's Chat Trigger (responseMode:
// "streaming") so the caller can pipe it straight through to the browser
// instead of waiting for the full reply.
// `principal` is the verified credential's principal (ID-0 step 3), never a
// client-supplied value.
export async function streamFromN8n(request: ChatRequest, principal: string): Promise<Response> {
  if (!N8N_WEBHOOK_URL) {
    throw new Error("N8N_WEBHOOK_URL is not configured");
  }

  const res = await fetch(N8N_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...agentServiceHeaders(principal) },
    // n8n's Chat Trigger expects `chatInput`/`sessionId`, not our own ChatRequest shape.
    body: JSON.stringify({ chatInput: request.message, sessionId: request.sessionId, userId: principal }),
  });

  if (!res.ok || !res.body) {
    throw new Error(`n8n webhook responded with ${res.status}`);
  }

  return res;
}
