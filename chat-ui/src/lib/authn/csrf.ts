// CSRF (contract §3.7.1): exact-match Origin validation plus a signed
// double-submit token bound to the credential.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const CSRF_COOKIE_NAME = "amy_csrf";
export const CSRF_HEADER_NAME = "x-csrf-token";
export const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function parseAllowedOrigins(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

export type OriginCheck = "ok" | "missing" | "foreign";

/** Origin must exactly equal an allowed origin; without Origin, a same-origin Referer is required. */
export function checkOrigin(origin: string | null, referer: string | null, allowed: string[]): OriginCheck {
  if (origin) return allowed.includes(origin) ? "ok" : "foreign";
  if (referer) {
    try {
      return allowed.includes(new URL(referer).origin) ? "ok" : "foreign";
    } catch {
      return "foreign";
    }
  }
  return "missing";
}

function sign(secret: string, credentialId: string, nonce: string): string {
  return createHmac("sha256", secret).update(`${credentialId}.${nonce}`).digest("base64url");
}

/** The amy_csrf cookie value for a credential: <nonce>.<HMAC(secret, credentialId.nonce)>. */
export function makeCsrfToken(secret: string, credentialId: string): string {
  const nonce = randomBytes(18).toString("base64url");
  return `${nonce}.${sign(secret, credentialId, nonce)}`;
}

/** Header, cookie and binding must all agree. */
export function verifyCsrf(secret: string, credentialId: string, cookie: string | undefined, header: string | null): boolean {
  if (!cookie || !header || cookie.length !== header.length) return false;
  if (!timingSafeEqual(Buffer.from(cookie), Buffer.from(header))) return false;
  const [nonce, sig, extra] = cookie.split(".");
  if (!nonce || !sig || extra !== undefined) return false;
  const expected = Buffer.from(sign(secret, credentialId, nonce));
  const actual = Buffer.from(sig);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
