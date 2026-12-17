import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { DISPLAY_COOKIE_NAME, SESSION_COOKIE_NAME, isValidDisplayToken, looksLikeLegacyToken } from "@/lib/auth";
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, STATE_CHANGING, checkOrigin, verifyCsrf } from "@/lib/authn/csrf";
import {
  CREDENTIAL_ID_HEADER, CREDENTIAL_KIND_HEADER, INTERNAL_HEADERS, PRINCIPAL_HEADER, getAuthRuntime,
} from "@/lib/authn/runtime";
import { authenticate } from "@/lib/authn/service";

// ID-0 step 3 (docs/memory-wp-id-0-auth-contract.md §3.1, §3.7): every
// request is authenticated against the auth database (revocation takes
// effect on the next request), fails closed (503) if that database is
// unreachable, and carries the verified principal to route handlers in
// internal headers. Client-supplied copies of those headers are dropped.

// Reachable without a credential: the login page/API, the health check
// (reports auth up/down), and the PWA install assets. None expose Amy data.
// /login also renders for a legacy token (§3.7.3), so the browser lands on
// login, not an error.
const PUBLIC_PATHS = new Set([
  "/login",
  "/api/auth/login",
  "/api/health",
  "/manifest.webmanifest",
  "/apple-icon.png",
  "/icon-192x192.png",
  "/icon-512x512.png",
  "/favicon.ico",
]);

// Amy's Display kiosk surface: read-only, reachable with a credential or the
// display token (unchanged by ID-0).
const DISPLAY_PATHS = new Set(["/display", "/api/display/stream", "/api/display/state"]);

function deny(request: NextRequest, error: string, status: number, clearSession: boolean) {
  const isApi = request.nextUrl.pathname.startsWith("/api/");
  let res: NextResponse;
  if (isApi) {
    res = NextResponse.json({ error }, { status });
  } else if (status === 401) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("from", request.nextUrl.pathname);
    res = NextResponse.redirect(loginUrl);
  } else {
    res = new NextResponse(error, { status });
  }
  if (clearSession) {
    res.cookies.delete(SESSION_COOKIE_NAME);
    res.cookies.delete(CSRF_COOKIE_NAME);
  }
  return res;
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const headers = new Headers(request.headers);
  for (const h of INTERNAL_HEADERS) headers.delete(h);
  const pass = () => NextResponse.next({ request: { headers } });

  if (PUBLIC_PATHS.has(pathname)) return pass();

  if (DISPLAY_PATHS.has(pathname)) {
    const queryToken = request.nextUrl.searchParams.get("token");
    if (isValidDisplayToken(queryToken)) {
      const clean = request.nextUrl.clone();
      clean.searchParams.delete("token");
      const res = NextResponse.redirect(clean);
      res.cookies.set(DISPLAY_COOKIE_NAME, queryToken!, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 10 * 365 * 24 * 60 * 60,
      });
      return res;
    }
    if (isValidDisplayToken(request.cookies.get(DISPLAY_COOKIE_NAME)?.value)) return pass();
  }

  // A bearer token (iOS) wins; a cookie on the same request is then ignored.
  const authHeader = request.headers.get("authorization");
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : undefined;
  const cookieToken = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  const token = bearer || cookieToken;
  const viaCookie = !bearer && !!cookieToken;

  // Legacy stateless tokens (§3.7.3): exactly logout and /login (public above).
  if (token && looksLikeLegacyToken(token)) {
    if (pathname === "/api/auth/logout" && request.method === "POST") return pass();
    return deny(request, "reauth_required", 401, viaCookie);
  }

  let runtime;
  let result;
  try {
    runtime = await getAuthRuntime();
    result = await authenticate(runtime.store, token, new Date());
  } catch (e) {
    console.error("auth: store unavailable or misconfigured:", e instanceof Error ? e.message : e);
    return deny(request, "auth_unavailable", 503, false); // fail closed: no legacy, cache or open fallback
  }
  if (result.status !== "ok") return deny(request, "unauthenticated", 401, viaCookie && !!token);
  const credential = result.credential;

  // CSRF (§3.7.1), cookie-authenticated state changes only; bearer is exempt.
  if (viaCookie && STATE_CHANGING.has(request.method)) {
    const origin = checkOrigin(request.headers.get("origin"), request.headers.get("referer"), runtime.cfg.allowedOrigins);
    if (origin !== "ok") return deny(request, "csrf_origin", 403, false);
    const ok = verifyCsrf(runtime.csrfSecret, credential.id, request.cookies.get(CSRF_COOKIE_NAME)?.value, request.headers.get(CSRF_HEADER_NAME));
    if (!ok) return deny(request, "csrf_token", 403, false);
  }

  headers.set(PRINCIPAL_HEADER, credential.principal);
  headers.set(CREDENTIAL_ID_HEADER, credential.id);
  headers.set(CREDENTIAL_KIND_HEADER, credential.kind);
  return pass();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image).*)"],
};
