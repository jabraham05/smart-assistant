import { Pool } from "pg";
import "./pg-types.js"; // BIGINT ids/counts as numbers, not strings
import type { Config } from "./config.js";

// event-bus opens read-only pools into two databases it doesn't otherwise
// own (coding_tasks, research) purely to answer "is a task currently
// running" - same precedent as notify.ts's getN8nPool: same Postgres
// host/user/password, just a different database name, not a new secret.

let codingTasksPool: Pool | undefined;

function getCodingTasksPool(config: Config): Pool {
  if (!codingTasksPool) {
    codingTasksPool = new Pool({
      host: config.postgres.host,
      port: config.postgres.port,
      database: config.codingTasksDbName,
      user: config.postgres.user,
      password: config.postgres.password,
    });
  }
  return codingTasksPool;
}

let researchPool: Pool | undefined;

function getResearchPool(config: Config): Pool {
  if (!researchPool) {
    researchPool = new Pool({
      host: config.postgres.host,
      port: config.postgres.port,
      database: config.researchDbName,
      user: config.postgres.user,
      password: config.postgres.password,
    });
  }
  return researchPool;
}

export interface WorkLevel {
  codingActive: number;
  researchActive: number;
  level: "low" | "high";
}

// "Actively in progress" per each database's own status model: coding_tasks
// has no separate queued state (running from the moment it's inserted, see
// postgres/init/03-create-coding-tasks-db.sql), research_sessions likewise
// (running | complete | failed, see postgres/init/08-create-knowledge-tables.sql).
// research_sessions replaces the old research_documents table, which the
// knowledge-engine cutover left dead - nothing has written to it since, so
// this query was silently reporting 0 unconditionally until this fix.
export async function getWorkLevel(config: Config): Promise<WorkLevel> {
  const [codingResult, researchResult] = await Promise.all([
    getCodingTasksPool(config).query<{ count: number }>(`SELECT count(*) FROM coding_tasks WHERE status = 'running'`),
    getResearchPool(config).query<{ count: number }>(
      `SELECT count(*) FROM research_sessions WHERE status = 'running'`,
    ),
  ]);

  const codingActive = codingResult.rows[0].count;
  const researchActive = researchResult.rows[0].count;

  return {
    codingActive,
    researchActive,
    level: codingActive + researchActive > 0 ? "high" : "low",
  };
}

export interface RunningWork {
  coding: Array<{ id: number; description: string; latestStatus: string | null; attemptCount: number; startedAt: string }>;
  research: Array<{ id: number; topic: string; startedAt: string }>;
  researchQueued: number;
}

// Detail behind getWorkLevel's counts, for Amy's Display activity/system
// views (see display/views.ts) - same read-only pools, same "actively in
// progress" definition per database.
export async function getRunningWork(config: Config): Promise<RunningWork> {
  const [coding, research, queued] = await Promise.all([
    getCodingTasksPool(config).query<{
      id: number;
      task_description: string;
      latest_status: string | null;
      attempt_count: number;
      created_at: Date;
    }>(
      `SELECT id, task_description, latest_status, attempt_count, created_at
         FROM coding_tasks WHERE status = 'running' ORDER BY created_at DESC LIMIT 5`,
    ),
    getResearchPool(config).query<{ id: number; topic: string; created_at: Date }>(
      `SELECT id, topic, created_at FROM research_sessions WHERE status = 'running' ORDER BY created_at DESC LIMIT 5`,
    ),
    getResearchPool(config).query<{ count: number }>(`SELECT count(*) FROM research_queue WHERE status = 'pending'`),
  ]);
  return {
    coding: coding.rows.map((r) => ({
      id: r.id,
      description: r.task_description,
      latestStatus: r.latest_status,
      attemptCount: r.attempt_count,
      startedAt: new Date(r.created_at).toISOString(),
    })),
    research: research.rows.map((r) => ({ id: r.id, topic: r.topic, startedAt: new Date(r.created_at).toISOString() })),
    researchQueued: queued.rows[0].count,
  };
}
