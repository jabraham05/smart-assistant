import { NextResponse } from "next/server";
import { setBrowserCookies } from "@/lib/authn/cookies";
import { checkOrigin } from "@/lib/authn/csrf";
import { getAuthRuntime, sourceAddress } from "@/lib/authn/runtime";
import { login } from "@/lib/authn/service";
import type { CredentialKind } from "@/lib/authn/tokens";

// ID-0 step 3 login (docs/memory-wp-id-0-auth-contract.md §3.1, §3.7.1, §3.7.2).
//  - A browser sends Origin: it must exactly match AMY_PUBLIC_ORIGINS (login
//    CSRF). It gets a per-session credential as an httpOnly cookie plus the
//    amy_csrf cookie, and NO token in the body.
//  - A native client (the iOS app) sends no Origin. It gets a per-device
//    credential in the body, named by `deviceName` if sent (the app starts
//    sending it in rollout step 5).
//  - Failures don't say why; rate limiting answers 429 with Retry-After.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function POST(request: Request) {
  let runtime;
  try {
    runtime = await getAuthRuntime();
  } catch (e) {
    console.error("auth: login unavailable:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "auth_unavailable" }, { status: 503 });
  }

  const origin = request.headers.get("origin");
  if (origin && checkOrigin(origin, null, runtime.cfg.allowedOrigins) !== "ok") {
    return NextResponse.json({ error: "csrf_origin" }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const password = typeof body?.password === "string" ? body.password : "";
  const rawDevice = typeof body?.deviceName === "string" ? body.deviceName.trim().slice(0, 80) : "";
  const credentialKind: CredentialKind = origin ? "browser" : "ios";
  const deviceName = credentialKind === "ios" ? rawDevice || "iOS app" : null;

  let result;
  try {
    result = await login(runtime.store, runtime.cfg, {
      password, source: sourceAddress(request), credentialKind, deviceName, csrfSecret: runtime.csrfSecret,
    }, new Date());
  } catch (e) {
    console.error("auth: login failed closed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "auth_unavailable" }, { status: 503 });
  }

  if (result.kind === "rate_limited") {
    return NextResponse.json({ error: "rate_limited" }, { status: 429, headers: { "Retry-After": String(result.retryAfterS) } });
  }
  if (result.delayMs) await sleep(result.delayMs); // global slowdown: a delay, never a lockout
  if (result.kind === "failed") {
    return NextResponse.json({ error: "login_failed" }, { status: 401 });
  }

  if (result.credential.kind === "browser") {
    const res = NextResponse.json({ ok: true, kind: "browser" });
    setBrowserCookies(res, request, result.token, result.csrf!);
    return res;
  }
  return NextResponse.json({
    ok: true, kind: "ios", token: result.token, expiresAt: result.credential.expires_at.toISOString(),
  });
}
