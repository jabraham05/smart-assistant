import type { NextResponse } from "next/server";
import { SESSION_COOKIE_NAME } from "@/lib/auth";
import { CSRF_COOKIE_NAME } from "./csrf";
import { BROWSER_TTL_MS } from "./policy";

// `secure` follows the actual request scheme (x-forwarded-proto first), not
// NODE_ENV: plain-HTTP LAN use would otherwise get a Secure cookie the
// browser silently refuses to store.
export function isHttps(request: Request): boolean {
  const proto = request.headers.get("x-forwarded-proto") ?? new URL(request.url).protocol.replace(":", "");
  return proto === "https";
}

export function setBrowserCookies(res: NextResponse, request: Request, token: string, csrf: string) {
  const base = { secure: isHttps(request), sameSite: "lax" as const, path: "/", maxAge: BROWSER_TTL_MS / 1000 };
  res.cookies.set(SESSION_COOKIE_NAME, token, { ...base, httpOnly: true });
  // Readable by the PWA's own script, which echoes it in X-CSRF-Token.
  res.cookies.set(CSRF_COOKIE_NAME, csrf, { ...base, httpOnly: false });
}

export function clearBrowserCookies(res: NextResponse) {
  res.cookies.delete(SESSION_COOKIE_NAME);
  res.cookies.delete(CSRF_COOKIE_NAME);
}
