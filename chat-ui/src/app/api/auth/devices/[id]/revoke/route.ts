import { NextResponse } from "next/server";
import { getAuthRuntime, requestAuth } from "@/lib/authn/runtime";
import { revokeDevice } from "@/lib/authn/service";

// Revoke one of the principal's own credentials. Takes effect on that
// credential's next request (revocation is read on every request).
export async function POST(request: Request, ctx: RouteContext<"/api/auth/devices/[id]/revoke">) {
  const auth = requestAuth(request);
  if (!auth) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const { id } = await ctx.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "not_found" }, { status: 404 });
  try {
    const { store } = await getAuthRuntime();
    const ok = await revokeDevice(store, auth.principal, id, new Date());
    return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "not_found" }, { status: 404 });
  } catch (e) {
    console.error("auth: revoke failed closed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "auth_unavailable" }, { status: 503 });
  }
}
