import { NextRequest, NextResponse } from "next/server";
import { getLearningModeStatus, setLearningMode } from "@/lib/event-bus-client";

export async function GET() {
  try {
    const state = await getLearningModeStatus();
    return NextResponse.json(state);
  } catch (e) {
    console.error("failed to fetch learning mode status from event-bus:", e);
    return NextResponse.json({ error: "failed to reach event-bus" }, { status: 502 });
  }
}

export async function POST(req: NextRequest) {
  const body = (await req.json()) as { enabled?: boolean; sessionId?: string };
  if (typeof body.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled (boolean) is required" }, { status: 400 });
  }
  try {
    const state = await setLearningMode(body.enabled, body.sessionId);
    return NextResponse.json(state);
  } catch (e) {
    console.error("failed to toggle learning mode via event-bus:", e);
    return NextResponse.json({ error: "failed to reach event-bus" }, { status: 502 });
  }
}
