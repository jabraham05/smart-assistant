// The credential store interface (contract §3.4). PgAuthStore (store-pg.ts) is
// the real one; MemoryAuthStore (below) backs the unit tests. No raw token,
// password or hash ever enters the audit log.
import { randomUUID } from "node:crypto";
import type { AttemptState, CredentialRow } from "./policy";
import type { CredentialKind } from "./tokens";

export interface NewCredential {
  tokenHash: Buffer;
  principal: string;
  kind: CredentialKind;
  deviceName: string | null;
  now: Date;
  expiresAt: Date;
  familyId: string;
  familyIssuedAt: Date;
  rotatedFrom: string | null;
}

export interface AuditEvent {
  event: string;
  credentialId?: string | null;
  principal?: string | null;
  source?: string | null;
  detail?: Record<string, unknown>;
}

export interface AuthStore {
  ping(): Promise<void>;
  findByHash(hash: Buffer): Promise<CredentialRow | null>;
  findById(id: string): Promise<CredentialRow | null>;
  insert(c: NewCredential): Promise<CredentialRow>;
  touch(id: string, now: Date, expiresAt: Date): Promise<void>;
  revoke(id: string, reason: string, now: Date): Promise<boolean>;
  revokeAllForPrincipal(principal: string, reason: string, now: Date): Promise<number>;
  revokeAll(reason: string, now: Date): Promise<number>;
  listForPrincipal(principal: string): Promise<CredentialRow[]>;
  /** Atomically: insert the new credential and revoke the old one (reason "rotated"). Null if the old one was already revoked. */
  rotate(oldId: string, next: NewCredential): Promise<CredentialRow | null>;
  getAttempts(source: string): Promise<AttemptState | null>;
  putAttempts(source: string, state: AttemptState): Promise<void>;
  clearAttempts(source: string): Promise<void>;
  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
  audit(e: AuditEvent): Promise<void>;
}

export class MemoryAuthStore implements AuthStore {
  creds = new Map<string, CredentialRow & { hash: string }>();
  attempts = new Map<string, AttemptState>();
  meta = new Map<string, string>();
  audits: AuditEvent[] = [];
  down = false;

  private up() {
    if (this.down) throw new Error("auth store unavailable");
  }
  private plain(r: CredentialRow & { hash: string }): CredentialRow {
    const row: CredentialRow & { hash?: string } = { ...r };
    delete row.hash;
    return row;
  }
  async ping() { this.up(); }
  async findByHash(hash: Buffer) {
    this.up();
    const h = hash.toString("hex");
    for (const r of this.creds.values()) if (r.hash === h) return this.plain(r);
    return null;
  }
  async findById(id: string) {
    this.up();
    const r = this.creds.get(id);
    return r ? this.plain(r) : null;
  }
  async insert(c: NewCredential) {
    this.up();
    const row = {
      id: randomUUID(), hash: c.tokenHash.toString("hex"), principal: c.principal, kind: c.kind,
      device_name: c.deviceName, created_at: c.now, last_used_at: null, expires_at: c.expiresAt,
      revoked_at: null, revoked_reason: null, family_id: c.familyId, family_issued_at: c.familyIssuedAt,
      rotated_from: c.rotatedFrom,
    };
    this.creds.set(row.id, row);
    return this.plain(row);
  }
  async touch(id: string, now: Date, expiresAt: Date) {
    this.up();
    const r = this.creds.get(id);
    if (r) { r.last_used_at = now; r.expires_at = expiresAt; }
  }
  async revoke(id: string, reason: string, now: Date) {
    this.up();
    const r = this.creds.get(id);
    if (!r || r.revoked_at) return false;
    r.revoked_at = now; r.revoked_reason = reason;
    return true;
  }
  async revokeAllForPrincipal(principal: string, reason: string, now: Date) {
    this.up();
    let n = 0;
    for (const r of this.creds.values()) if (r.principal === principal && !r.revoked_at) { r.revoked_at = now; r.revoked_reason = reason; n++; }
    return n;
  }
  async revokeAll(reason: string, now: Date) {
    this.up();
    let n = 0;
    for (const r of this.creds.values()) if (!r.revoked_at) { r.revoked_at = now; r.revoked_reason = reason; n++; }
    return n;
  }
  async listForPrincipal(principal: string) {
    this.up();
    return [...this.creds.values()].filter((r) => r.principal === principal).map((r) => this.plain(r));
  }
  async rotate(oldId: string, next: NewCredential) {
    this.up();
    const old = this.creds.get(oldId);
    if (!old || old.revoked_at) return null;
    const row = await this.insert(next);
    old.revoked_at = next.now; old.revoked_reason = "rotated";
    return row;
  }
  async getAttempts(source: string) { this.up(); return this.attempts.get(source) ?? null; }
  async putAttempts(source: string, s: AttemptState) { this.up(); this.attempts.set(source, { ...s }); }
  async clearAttempts(source: string) { this.up(); this.attempts.delete(source); }
  async getMeta(key: string) { this.up(); return this.meta.get(key) ?? null; }
  async setMeta(key: string, value: string) { this.up(); this.meta.set(key, value); }
  async audit(e: AuditEvent) { this.up(); this.audits.push(e); }
}
