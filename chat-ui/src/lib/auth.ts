import { createHash, timingSafeEqual } from "node:crypto";

// The shared password stays the login secret (single owner, see
// docs/iphone-pwa-implementation-plan.md section 8). What it issues changed in
// ID-0 step 3: per-session / per-device credentials stored as hashes in the
// auth database (lib/authn/), replacing the stateless expiresAt.HMAC token.
export const SESSION_COOKIE_NAME = "amy_session";

function digest(input: string) {
  return createHash("sha256").update(input).digest();
}

// Fixed-length digests either side so timingSafeEqual never throws on a
// length mismatch (and comparing raw variable-length strings would leak
// length/prefix timing anyway).
export function checkPassword(candidate: string): boolean {
  const expected = process.env.AMY_AUTH_PASSWORD;
  if (!expected) return false;
  return timingSafeEqual(digest(candidate), digest(expected));
}

// The retired stateless token, "<expiresAtMs>.<hex HMAC-SHA256>". From step 3
// on it authorizes exactly two things (contract §3.7.3): POST
// /api/auth/logout and rendering /login. Its format is all that matters now.
const LEGACY_TOKEN_RE = /^\d{10,}\.[0-9a-f]{64}$/;
export function looksLikeLegacyToken(token: string | undefined | null): boolean {
  return !!token && LEGACY_TOKEN_RE.test(token);
}

// Amy's Display (docs/amy-display.md): the Pi's kiosk browser can't type a
// password and shouldn't hold a 30-day session that silently expires on a
// wall screen. It instead carries a long-lived, read-only display token
// (DISPLAY_ACCESS_TOKEN) - accepted ONLY on the display page and its two
// read endpoints (see proxy.ts's DISPLAY_PATHS), never anywhere else.
export const DISPLAY_COOKIE_NAME = "amy_display";

export function isValidDisplayToken(token: string | null | undefined): boolean {
  const expected = process.env.DISPLAY_ACCESS_TOKEN;
  if (!expected || !token) return false;
  return timingSafeEqual(digest(token), digest(expected));
}
