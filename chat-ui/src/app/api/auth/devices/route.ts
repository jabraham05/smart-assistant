import { NextResponse } from "next/server";
import { getAuthRuntime, requestAuth } from "@/lib/authn/runtime";
import { listDevices } from "@/lib/authn/service";

// The Devices list (contract §3.1): every credential issued to this
// principal, current and revoked. Never a token or hash.
export async function GET(request: Request) {
  const auth = requestAuth(request);
  if (!auth) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  try {
    const { store } = await getAuthRuntime();
    return NextResponse.json({ devices: await listDevices(store, auth.principal, auth.credentialId) });
  } catch (e) {
    console.error("auth: devices unavailable:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "auth_unavailable" }, { status: 503 });
  }
}
