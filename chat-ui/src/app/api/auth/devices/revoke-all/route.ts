import { NextResponse } from "next/server";
import { clearBrowserCookies } from "@/lib/authn/cookies";
import { getAuthRuntime, requestAuth } from "@/lib/authn/runtime";
import { revokeAllDevices } from "@/lib/authn/service";

// "Revoke all": every credential of this principal, including the one making
// the request, so the caller must log in again.
export async function POST(request: Request) {
  const auth = requestAuth(request);
  if (!auth) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  try {
    const { store } = await getAuthRuntime();
    const revoked = await revokeAllDevices(store, auth.principal, new Date());
    const res = NextResponse.json({ ok: true, revoked });
    clearBrowserCookies(res);
    return res;
  } catch (e) {
    console.error("auth: revoke-all failed closed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "auth_unavailable" }, { status: 503 });
  }
}
