// Pure lifetime and login-abuse rules (contract §3.1, §3.7.2, §3.7.5, §3.7.6).
// Every function takes `now`, so tests use a fake clock.
import type { CredentialKind } from "./tokens";

const DAY_MS = 24 * 60 * 60 * 1000;
export const BROWSER_TTL_MS = 30 * DAY_MS; // fixed from issue
export const IOS_IDLE_MS = 90 * DAY_MS; // sliding inactivity limit
export const IOS_FAMILY_MAX_MS = 180 * DAY_MS; // absolute, from the family's first login
export const IOS_ROTATE_AFTER_MS = 30 * DAY_MS; // the app rotates after this

export interface CredentialRow {
  id: string;
  principal: string;
  kind: CredentialKind;
  device_name: string | null;
  created_at: Date;
  last_used_at: Date | null;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: string | null;
  family_id: string;
  family_issued_at: Date;
  rotated_from: string | null;
}

/** Expiry for a credential issued now, in a family first issued at familyIssuedAt. */
export function expiryFor(kind: CredentialKind, now: Date, familyIssuedAt: Date): Date {
  if (kind === "browser") return new Date(now.getTime() + BROWSER_TTL_MS);
  return new Date(Math.min(now.getTime() + IOS_IDLE_MS, familyIssuedAt.getTime() + IOS_FAMILY_MAX_MS));
}

export type CredentialStatus = "ok" | "revoked" | "expired";

export function credentialStatus(row: CredentialRow, now: Date): CredentialStatus {
  if (row.revoked_at) return "revoked";
  const t = now.getTime();
  if (t >= row.expires_at.getTime()) return "expired";
  if (row.kind === "ios") {
    if (t >= row.family_issued_at.getTime() + IOS_FAMILY_MAX_MS) return "expired";
    const lastActive = (row.last_used_at ?? row.created_at).getTime();
    if (t >= lastActive + IOS_IDLE_MS) return "expired";
  }
  return "ok";
}

// ---- login abuse (§3.7.2) ----
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_FREE_FAILURES = 5;
export const LOGIN_BACKOFF_CAP_S = 15 * 60;
export const GLOBAL_WINDOW_MS = 60 * 60 * 1000;
export const GLOBAL_FAILURE_THRESHOLD = 30;
export const GLOBAL_SLOWDOWN_MS = 2000; // fixed delay per attempt above the threshold: never a lockout
export const GLOBAL_SOURCE = "*global*";

export interface AttemptState {
  window_start: Date;
  failures: number;
  next_allowed_at: Date | null;
}

/** Seconds an address must wait after its n-th failure in the window: 1, 2, 4 ... capped at 15 min. */
export function backoffSeconds(failures: number): number {
  if (failures < LOGIN_FREE_FAILURES) return 0;
  return Math.min(LOGIN_BACKOFF_CAP_S, 2 ** (failures - LOGIN_FREE_FAILURES));
}

/** Retry-After seconds if this address is currently blocked, else 0. */
export function retryAfterSeconds(state: AttemptState | null, now: Date): number {
  if (!state?.next_allowed_at) return 0;
  const ms = state.next_allowed_at.getTime() - now.getTime();
  return ms > 0 ? Math.ceil(ms / 1000) : 0;
}

/** The per-address state after one more failure at `now`. */
export function afterFailure(state: AttemptState | null, now: Date): AttemptState {
  const fresh = !state || now.getTime() - state.window_start.getTime() >= LOGIN_WINDOW_MS;
  const failures = fresh ? 1 : state.failures + 1;
  const wait = backoffSeconds(failures);
  return {
    window_start: fresh ? now : state.window_start,
    failures,
    next_allowed_at: wait > 0 ? new Date(now.getTime() + wait * 1000) : null,
  };
}

/** The global hourly counter after one more failure. */
export function afterGlobalFailure(state: AttemptState | null, now: Date): AttemptState {
  const fresh = !state || now.getTime() - state.window_start.getTime() >= GLOBAL_WINDOW_MS;
  return { window_start: fresh ? now : state.window_start, failures: fresh ? 1 : state.failures + 1, next_allowed_at: null };
}

/** Fixed delay to apply to every login attempt while the global counter is over the threshold. */
export function globalDelayMs(state: AttemptState | null, now: Date): number {
  if (!state || now.getTime() - state.window_start.getTime() >= GLOBAL_WINDOW_MS) return 0;
  return state.failures > GLOBAL_FAILURE_THRESHOLD ? GLOBAL_SLOWDOWN_MS : 0;
}
