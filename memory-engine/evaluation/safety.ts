// Guards that keep the benchmark off the live database.
//
// Layered, so no single mistake can point it at real data:
//  1. Target check (pure, before connecting): loopback host only, never
//     the compose hostname, never the default port, credentials and a
//     sentinel nonce supplied explicitly. The runner never reads .env or
//     POSTGRES_* variables.
//  2. Sentinel check (after connecting, before any write): the database
//     must contain the eval_sentinel table holding the nonce the launcher
//     generated for this run, and memory_entries must be empty. A live
//     database has neither.
//  3. Reader check: retrieval runs as a SELECT-only role whose
//     transactions default to read-only; the runner proves a write by that
//     role fails before scoring anything.
import type { Pool } from "pg";

export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafetyError";
  }
}
export const SAFETY_EXIT_CODE = 3;

export interface Target {
  host: string;
  port: number;
  adminUser: string;
  adminPassword: string;
  readerUser: string;
  readerPassword: string;
  sentinel: string;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export function assertSafeTarget(env: NodeJS.ProcessEnv): Target {
  const host = env.EVAL_DB_HOST ?? "";
  const port = Number(env.EVAL_DB_PORT);
  if (!LOOPBACK.has(host)) throw new SafetyError(`EVAL_DB_HOST must be a loopback address (the throwaway container's published port), got ${JSON.stringify(host)}`);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new SafetyError("EVAL_DB_PORT must be the throwaway container's published port");
  if (port === 5432) throw new SafetyError("refusing port 5432: the throwaway container publishes a random port, 5432 is a real server");
  const sentinel = env.EVAL_SENTINEL ?? "";
  if (sentinel.length < 16) throw new SafetyError("EVAL_SENTINEL (the launcher's per-run nonce) is missing or too short");
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new SafetyError(`${k} is required (supplied by the launcher, never read from .env)`);
    return v;
  };
  return {
    host,
    port,
    adminUser: need("EVAL_DB_ADMIN_USER"),
    adminPassword: need("EVAL_DB_ADMIN_PASSWORD"),
    readerUser: need("EVAL_DB_READER_USER"),
    readerPassword: need("EVAL_DB_READER_PASSWORD"),
    sentinel,
  };
}

// Both databases the runner writes to (memory: turns; research: facts via
// the write API) must carry this run's nonce and start empty.
export const THROWAWAY_DATABASES = {
  memory: "memory_entries",
  research: "memory_relations",
} as const;

export async function assertThrowawayDatabase(
  admin: Pool, sentinel: string, database: keyof typeof THROWAWAY_DATABASES = "memory",
): Promise<void> {
  const table = THROWAWAY_DATABASES[database];
  const db = await admin.query<{ current_database: string }>("SELECT current_database()");
  if (db.rows[0].current_database !== database) throw new SafetyError("connected to the wrong database");
  const has = await admin.query("SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'eval_sentinel'");
  if (has.rowCount !== 1) throw new SafetyError("no eval_sentinel table: this is not a throwaway benchmark database");
  const nonce = await admin.query<{ nonce: string }>("SELECT nonce FROM eval_sentinel");
  if (nonce.rowCount !== 1 || nonce.rows[0].nonce !== sentinel) throw new SafetyError("eval_sentinel nonce does not match this run");
  const rows = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
  if (rows.rows[0].n !== 0) throw new SafetyError(`${table} already has ${rows.rows[0].n} rows: refusing to load fixtures over existing data`);
}

export async function assertReaderCannotWrite(
  reader: Pool, database: keyof typeof THROWAWAY_DATABASES = "memory",
): Promise<void> {
  const ro = await reader.query<{ transaction_read_only: string }>("SHOW transaction_read_only");
  if (ro.rows[0].transaction_read_only !== "on") throw new SafetyError("reader role is not read-only by default");
  try {
    await reader.query(`DELETE FROM ${THROWAWAY_DATABASES[database]} WHERE false`);
  } catch {
    return; // expected: read-only transaction / permission denied
  }
  throw new SafetyError("reader role was able to execute a write statement");
}
