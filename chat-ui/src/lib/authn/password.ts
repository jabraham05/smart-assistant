// Password fingerprint for change detection (contract §3.7.5). Salted scrypt,
// so a copy of auth_meta can't be used to test password guesses cheaply.
// Never the password, never a plain hash of it.
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const KEYLEN = 32;

export function passwordFingerprint(password: string, salt: Buffer = randomBytes(16)): string {
  const hash = scryptSync(password, salt, KEYLEN);
  return `scrypt$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function fingerprintMatches(password: string, fingerprint: string | null | undefined): boolean {
  const [scheme, saltB64, hashB64] = (fingerprint ?? "").split("$");
  if (scheme !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64url");
  const actual = scryptSync(password, Buffer.from(saltB64, "base64url"), KEYLEN);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
