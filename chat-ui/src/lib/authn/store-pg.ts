// Postgres AuthStore: the `auth` database, connected as the restricted
// role amy_auth (postgres/init/41-create-auth-db.sql). Revocation is read
// from the database on every request: nothing here caches a positive result.
import { Pool, type PoolClient } from "pg";
import type { AttemptState, CredentialRow } from "./policy";
import type { AuditEvent, AuthStore, NewCredential } from "./store";

const COLS = `id, principal, kind, device_name, created_at, last_used_at, expires_at,
  revoked_at, revoked_reason, family_id, family_issued_at, rotated_from`;

export function poolFromEnv(env: NodeJS.ProcessEnv = process.env): Pool {
  return new Pool({
    host: env.AUTH_DB_HOST || "postgres",
    port: Number(env.AUTH_DB_PORT || 5432),
    database: env.AUTH_DB_NAME || "auth",
    user: env.AUTH_DB_USER || "amy_auth",
    password: env.AUTH_DB_PASSWORD,
    max: 5,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30000,
    statement_timeout: 5000,
  });
}

export class PgAuthStore implements AuthStore {
  constructor(private pool: Pool) {}

  async ping() { await this.pool.query("SELECT 1"); }

  async findByHash(hash: Buffer) {
    const r = await this.pool.query<CredentialRow>(`SELECT ${COLS} FROM auth_credentials WHERE token_sha256 = $1`, [hash]);
    return r.rows[0] ?? null;
  }
  async findById(id: string) {
    const r = await this.pool.query<CredentialRow>(`SELECT ${COLS} FROM auth_credentials WHERE id = $1`, [id]);
    return r.rows[0] ?? null;
  }
  private async insertWith(q: Pool | PoolClient, c: NewCredential) {
    const r = await q.query<CredentialRow>(
      `INSERT INTO auth_credentials (token_sha256, principal, kind, device_name, created_at, expires_at, family_id, family_issued_at, rotated_from)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${COLS}`,
      [c.tokenHash, c.principal, c.kind, c.deviceName, c.now, c.expiresAt, c.familyId, c.familyIssuedAt, c.rotatedFrom],
    );
    return r.rows[0];
  }
  async insert(c: NewCredential) { return this.insertWith(this.pool, c); }
  async touch(id: string, now: Date, expiresAt: Date) {
    await this.pool.query(`UPDATE auth_credentials SET last_used_at = $2, expires_at = $3 WHERE id = $1 AND revoked_at IS NULL`, [id, now, expiresAt]);
  }
  async revoke(id: string, reason: string, now: Date) {
    const r = await this.pool.query(`UPDATE auth_credentials SET revoked_at = $3, revoked_reason = $2 WHERE id = $1 AND revoked_at IS NULL`, [id, reason, now]);
    return (r.rowCount ?? 0) > 0;
  }
  async revokeAllForPrincipal(principal: string, reason: string, now: Date) {
    const r = await this.pool.query(`UPDATE auth_credentials SET revoked_at = $3, revoked_reason = $2 WHERE principal = $1 AND revoked_at IS NULL`, [principal, reason, now]);
    return r.rowCount ?? 0;
  }
  async revokeAll(reason: string, now: Date) {
    const r = await this.pool.query(`UPDATE auth_credentials SET revoked_at = $2, revoked_reason = $1 WHERE revoked_at IS NULL`, [reason, now]);
    return r.rowCount ?? 0;
  }
  async listForPrincipal(principal: string) {
    const r = await this.pool.query<CredentialRow>(`SELECT ${COLS} FROM auth_credentials WHERE principal = $1 ORDER BY created_at DESC`, [principal]);
    return r.rows;
  }
  async rotate(oldId: string, next: NewCredential) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const old = await client.query(`SELECT id FROM auth_credentials WHERE id = $1 AND revoked_at IS NULL FOR UPDATE`, [oldId]);
      if (old.rowCount === 0) { await client.query("ROLLBACK"); return null; }
      const row = await this.insertWith(client, next);
      await client.query(`UPDATE auth_credentials SET revoked_at = $2, revoked_reason = 'rotated' WHERE id = $1`, [oldId, next.now]);
      await client.query("COMMIT");
      return row;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }
  async getAttempts(source: string) {
    const r = await this.pool.query<AttemptState>(`SELECT window_start, failures, next_allowed_at FROM auth_login_attempts WHERE source = $1`, [source]);
    return r.rows[0] ?? null;
  }
  async putAttempts(source: string, s: AttemptState) {
    await this.pool.query(
      `INSERT INTO auth_login_attempts (source, window_start, failures, next_allowed_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (source) DO UPDATE SET window_start = EXCLUDED.window_start, failures = EXCLUDED.failures, next_allowed_at = EXCLUDED.next_allowed_at`,
      [source, s.window_start, s.failures, s.next_allowed_at],
    );
  }
  async clearAttempts(source: string) { await this.pool.query(`DELETE FROM auth_login_attempts WHERE source = $1`, [source]); }
  async getMeta(key: string) {
    const r = await this.pool.query<{ value: string }>(`SELECT value FROM auth_meta WHERE key = $1`, [key]);
    return r.rows[0]?.value ?? null;
  }
  async setMeta(key: string, value: string) {
    await this.pool.query(`INSERT INTO auth_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, value]);
  }
  async audit(e: AuditEvent) {
    await this.pool.query(
      `INSERT INTO auth_audit (event, credential_id, principal, source, detail) VALUES ($1, $2, $3, $4, $5)`,
      [e.event, e.credentialId ?? null, e.principal ?? null, e.source ?? null, JSON.stringify(e.detail ?? {})],
    );
  }
}
