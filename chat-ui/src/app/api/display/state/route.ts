import { NextResponse } from "next/server";

// One-shot read of the current display (the page's fallback when the SSE
// stream can't connect) - proxies event-bus's GET /display/state.
const EVENT_BUS_URL = process.env.EVENT_BUS_URL ?? "http://event-bus:3004";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const res = await fetch(`${EVENT_BUS_URL}/display/state`, { cache: "no-store" });
    if (!res.ok) return NextResponse.json({ error: `event-bus returned ${res.status}` }, { status: 502 });
    return NextResponse.json(await res.json());
  } catch (e) {
    console.error("failed to fetch display state from event-bus:", e);
    return NextResponse.json({ error: "failed to reach event-bus" }, { status: 502 });
  }
}
