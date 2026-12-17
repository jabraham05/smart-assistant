import { NextResponse } from "next/server";
import { clearBrowserCookies } from "@/lib/authn/cookies";
import { getAuthRuntime, requestAuth } from "@/lib/authn/runtime";
import { logout } from "@/lib/authn/service";

// Logout revokes the presented credential server-side (contract §3.7.5), so
// re-using it gets 401. A legacy token reaches here without a verified
// credential (proxy.ts lets exactly this route through for it): the cookies
// are cleared and nothing else happens.
export async function POST(request: Request) {
  const auth = requestAuth(request);
  if (auth) {
    try {
      const { store } = await getAuthRuntime();
      const row = await store.findById(auth.credentialId);
      if (row) await logout(store, row, new Date());
    } catch (e) {
      console.error("auth: logout failed closed:", e instanceof Error ? e.message : e);
      return NextResponse.json({ error: "auth_unavailable" }, { status: 503 });
    }
  }
  const res = NextResponse.json({ ok: true });
  clearBrowserCookies(res);
  return res;
}
