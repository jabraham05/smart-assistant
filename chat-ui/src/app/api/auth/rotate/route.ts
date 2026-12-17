import { NextResponse } from "next/server";
import { getAuthRuntime, requestAuth } from "@/lib/authn/runtime";
import { rotate } from "@/lib/authn/service";

// iOS credential rotation (contract §3.7.5): one transaction issues the new
// credential and revokes the presented one. The response carries the new
// token only; if it's lost, the app logs in again. Rotation never extends the
// family's 180-day cap. Browser sessions don't rotate.
export async function POST(request: Request) {
  const auth = requestAuth(request);
  if (!auth) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  if (auth.kind !== "ios") return NextResponse.json({ error: "rotation_not_allowed" }, { status: 403 });
  try {
    const { store } = await getAuthRuntime();
    const row = await store.findById(auth.credentialId);
    if (!row) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    const result = await rotate(store, row, new Date());
    if (result.kind !== "ok") return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    return NextResponse.json({ ok: true, token: result.token, expiresAt: result.credential.expires_at.toISOString() });
  } catch (e) {
    console.error("auth: rotate failed closed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "auth_unavailable" }, { status: 503 });
  }
}
