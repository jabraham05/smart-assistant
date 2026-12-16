// ID-0 step 3: chat-ui as the identity provider (docs/memory-wp-id-0-auth-contract.md
// §3.1, §3.7). Every function takes the store and `now`, so the same code runs
// in production (PgAuthStore) and in fake-clock tests (MemoryAuthStore).
import { randomBytes, randomUUID } from "node:crypto";
import { checkPassword } from "@/lib/auth";
import { makeCsrfToken, parseAllowedOrigins } from "./csrf";
import { fingerprintMatches, passwordFingerprint } from "./password";
import {
  GLOBAL_SOURCE, IOS_ROTATE_AFTER_MS, afterFailure, afterGlobalFailure, credentialStatus, expiryFor, globalDelayMs,
  retryAfterSeconds, type CredentialRow,
} from "./policy";
import type { AuthStore } from "./store";
import { hashToken, newToken, tokenKind, type CredentialKind } from "./tokens";

export interface AuthConfig {
  ownerId: string;
  allowedOrigins: string[];
}

/** Fails closed: a missing owner ID or origin list is a configuration error, never "allow". */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const ownerId = (env.AMY_OWNER_ID ?? "").trim();
  const allowedOrigins = parseAllowedOrigins(env.AMY_PUBLIC_ORIGINS);
  if (!ownerId) throw new Error("AMY_OWNER_ID is not set");
  if (!allowedOrigins.length) throw new Error("AMY_PUBLIC_ORIGINS is not set");
  if (!env.AMY_AUTH_PASSWORD) throw new Error("AMY_AUTH_PASSWORD is not set");
  return { ownerId, allowedOrigins };
}

// ---- startup (§3.7.5): password-change revocation + the CSRF signing secret ----
export const META_PASSWORD = "password_fingerprint";
export const META_CSRF = "csrf_secret";

export async function startup(store: AuthStore, password: string, now: Date): Promise<{ csrfSecret: string; revoked: number }> {
  let revoked = 0;
  const fp = await store.getMeta(META_PASSWORD);
  if (!fingerprintMatches(password, fp)) {
    if (fp !== null) {
      revoked = await store.revokeAll("password_changed", now);
      await store.audit({ event: "revoke_all", detail: { reason: "password_changed", count: revoked } });
    }
    await store.setMeta(META_PASSWORD, passwordFingerprint(password));
  }
  let csrfSecret = await store.getMeta(META_CSRF);
  if (!csrfSecret) {
    csrfSecret = randomBytes(32).toString("base64url");
    await store.setMeta(META_CSRF, csrfSecret);
  }
  return { csrfSecret, revoked };
}

// ---- per-request authentication ----
export type AuthResult =
  | { status: "ok"; credential: CredentialRow }
  | { status: "none" | "invalid" | "revoked" | "expired" };

export async function authenticate(store: AuthStore, token: string | undefined, now: Date): Promise<AuthResult> {
  if (!token) return { status: "none" };
  if (!tokenKind(token)) return { status: "invalid" };
  const row = await store.findByHash(hashToken(token));
  if (!row) return { status: "invalid" };
  if (tokenKind(token) !== row.kind) return { status: "invalid" };
  const status = credentialStatus(row, now);
  if (status !== "ok") return { status };
  // iOS slides on use (90 days of inactivity, never past the family's 180 days);
  // browser expiry is fixed, only last_used_at moves.
  await store.touch(row.id, now, row.kind === "ios" ? expiryFor("ios", now, row.family_issued_at) : row.expires_at);
  return { status: "ok", credential: { ...row, last_used_at: now } };
}

// ---- login (§3.1, §3.7.2) ----
export type LoginResult =
  | { kind: "rate_limited"; retryAfterS: number }
  | { kind: "failed"; delayMs: number }
  | { kind: "ok"; delayMs: number; token: string; credential: CredentialRow; csrf: string | null };

export interface LoginInput {
  password: string;
  source: string;
  credentialKind: CredentialKind;
  deviceName: string | null;
  csrfSecret: string;
}

export async function login(store: AuthStore, cfg: AuthConfig, input: LoginInput, now: Date): Promise<LoginResult> {
  const per = await store.getAttempts(input.source);
  const wait = retryAfterSeconds(per, now);
  if (wait > 0) {
    await store.audit({ event: "login_rate_limited", source: input.source, detail: { retryAfterS: wait } });
    return { kind: "rate_limited", retryAfterS: wait };
  }
  const delayMs = globalDelayMs(await store.getAttempts(GLOBAL_SOURCE), now);

  if (!checkPassword(input.password)) {
    await store.putAttempts(input.source, afterFailure(per, now));
    await store.putAttempts(GLOBAL_SOURCE, afterGlobalFailure(await store.getAttempts(GLOBAL_SOURCE), now));
    await store.audit({ event: "login_failed", source: input.source }); // never the submitted password
    return { kind: "failed", delayMs };
  }

  await store.clearAttempts(input.source);
  const { token, hash } = newToken(input.credentialKind);
  const familyId = randomUUID();
  const credential = await store.insert({
    tokenHash: hash, principal: cfg.ownerId, kind: input.credentialKind, deviceName: input.deviceName,
    now, expiresAt: expiryFor(input.credentialKind, now, now), familyId, familyIssuedAt: now, rotatedFrom: null,
  });
  await store.audit({ event: "issue", credentialId: credential.id, principal: credential.principal, source: input.source, detail: { kind: credential.kind } });
  const csrf = input.credentialKind === "browser" ? makeCsrfToken(input.csrfSecret, credential.id) : null;
  return { kind: "ok", delayMs, token, credential, csrf };
}

// ---- lifecycle (§3.7.5) ----
export async function logout(store: AuthStore, credential: CredentialRow, now: Date): Promise<void> {
  if (await store.revoke(credential.id, "logout", now)) {
    await store.audit({ event: "revoke", credentialId: credential.id, principal: credential.principal, detail: { reason: "logout" } });
  }
}

export type RotateResult = { kind: "ok"; token: string; credential: CredentialRow } | { kind: "not_allowed" | "already_revoked" };

export async function rotate(store: AuthStore, credential: CredentialRow, now: Date): Promise<RotateResult> {
  if (credential.kind !== "ios") return { kind: "not_allowed" };
  const { token, hash } = newToken("ios");
  const next = await store.rotate(credential.id, {
    tokenHash: hash, principal: credential.principal, kind: "ios", deviceName: credential.device_name, now,
    expiresAt: expiryFor("ios", now, credential.family_issued_at), // never past the family's 180-day cap
    familyId: credential.family_id, familyIssuedAt: credential.family_issued_at, rotatedFrom: credential.id,
  });
  if (!next) return { kind: "already_revoked" };
  await store.audit({ event: "rotate", credentialId: next.id, principal: next.principal, detail: { rotatedFrom: credential.id } });
  return { kind: "ok", token, credential: next };
}

export function shouldRotate(credential: CredentialRow, now: Date): boolean {
  return credential.kind === "ios" && now.getTime() - credential.created_at.getTime() >= IOS_ROTATE_AFTER_MS;
}

export interface DeviceView {
  id: string; kind: CredentialKind; deviceName: string | null; createdAt: string; lastUsedAt: string | null;
  expiresAt: string; revokedAt: string | null; revokedReason: string | null; current: boolean;
}

export async function listDevices(store: AuthStore, principal: string, currentId: string): Promise<DeviceView[]> {
  return (await store.listForPrincipal(principal)).map((r) => ({
    id: r.id, kind: r.kind, deviceName: r.device_name, createdAt: r.created_at.toISOString(),
    lastUsedAt: r.last_used_at?.toISOString() ?? null, expiresAt: r.expires_at.toISOString(),
    revokedAt: r.revoked_at?.toISOString() ?? null, revokedReason: r.revoked_reason, current: r.id === currentId,
  }));
}

/** Revoke one of the principal's own credentials. False if it isn't theirs or was already revoked. */
export async function revokeDevice(store: AuthStore, principal: string, id: string, now: Date): Promise<boolean> {
  const row = await store.findById(id);
  if (!row || row.principal !== principal) return false;
  const ok = await store.revoke(id, "revoked_by_user", now);
  if (ok) await store.audit({ event: "revoke", credentialId: id, principal, detail: { reason: "revoked_by_user" } });
  return ok;
}

export async function revokeAllDevices(store: AuthStore, principal: string, now: Date): Promise<number> {
  const n = await store.revokeAllForPrincipal(principal, "revoke_all", now);
  await store.audit({ event: "revoke_all", principal, detail: { reason: "revoke_all", count: n } });
  return n;
}
