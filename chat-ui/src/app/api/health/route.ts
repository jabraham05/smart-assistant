import { NextResponse } from "next/server";
import { getAuthRuntime } from "@/lib/authn/runtime";

// Public (polled by the connection banner before login). Reports whether the
// auth database is reachable (contract §3.7.5): when it's down, every
// authenticated route and login answer 503.
export async function GET() {
  let auth: "up" | "down" = "down";
  try {
    const { store } = await getAuthRuntime();
    await store.ping();
    auth = "up";
  } catch {
    auth = "down";
  }
  return NextResponse.json({ ok: true, auth });
}
