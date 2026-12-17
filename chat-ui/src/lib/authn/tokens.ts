// ID-0 step 3 credentials (docs/memory-wp-id-0-auth-contract.md §3.1):
// 32 random bytes, base64url, prefixed amy_s_ (browser session) or amy_d_
// (iOS device). Only the SHA-256 of the full token is ever stored.
import { createHash, randomBytes } from "node:crypto";

export type CredentialKind = "browser" | "ios";

export const TOKEN_PREFIX: Record<CredentialKind, string> = { browser: "amy_s_", ios: "amy_d_" };
const TOKEN_RE = /^amy_([sd])_[A-Za-z0-9_-]{43}$/;

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function newToken(kind: CredentialKind): { token: string; hash: Buffer } {
  const token = TOKEN_PREFIX[kind] + randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}

/** The token's kind from its prefix, or null if it isn't a credential at all. */
export function tokenKind(token: string | undefined | null): CredentialKind | null {
  const m = token ? TOKEN_RE.exec(token) : null;
  if (!m) return null;
  return m[1] === "s" ? "browser" : "ios";
}
