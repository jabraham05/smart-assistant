import { NextRequest, NextResponse } from "next/server";
import { requestAuth } from "@/lib/authn/runtime";
import { streamFromN8n } from "@/lib/n8n-client";
import type { ChatRequest } from "@/types/chat";

export async function POST(req: NextRequest) {
  // ID-0 step 3 (contract §3.1, ID-T1): the turn is attributed to the
  // verified credential's principal. A userId in the body is ignored.
  const auth = requestAuth(req);
  if (!auth) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });

  const body: ChatRequest = await req.json();

  if (!body.message || !body.sessionId) {
    return NextResponse.json(
      { error: "message and sessionId are required" },
      { status: 400 }
    );
  }

  const n8nRes = await streamFromN8n({ message: body.message, sessionId: body.sessionId }, auth.principal);

  return new Response(n8nRes.body, {
    headers: { "Content-Type": "application/x-ndjson" },
  });
}
