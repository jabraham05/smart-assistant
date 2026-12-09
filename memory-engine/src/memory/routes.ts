import { Router, type Request, type Response } from "express";
import { Pool } from "pg";
import "../pg-types.js";
import type { Config } from "../config.js";
import { authenticate, type Caller } from "./auth.js";
import { MergeRefusedError, submitMerge } from "./merge.js";
import type { MessageLookup } from "./provenance.js";
import { ProposalError, normalizeType } from "./proposal.js";
import {
  IdempotencyConflictError,
  ProposalRejectedError,
  ProvenanceRefusedError,
  SourceNotAllowedError,
  VersionConflictError,
  auditFailureCount,
  getEntityContext,
  submitProposal,
  resolveEntity,
} from "./service.js";

// Separate pool: the knowledge model's tables live in the `research`
// database (next to `entities`), while memory-engine's own memory_entries
// live in `memory`. Ownership is the service, not the database.
let researchPool: Pool | undefined;
export function getResearchPool(config: Config): Pool {
  if (!researchPool) {
    researchPool = new Pool({
      host: config.postgres.host,
      port: config.postgres.port,
      database: config.researchDatabase,
      user: config.postgres.user,
      password: config.postgres.password,
    });
  }
  return researchPool;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER_ID_RE = /^[A-Za-z0-9._@-]{1,128}$/;

export interface MemoryRouterDeps {
  getPool: () => Pool;
  lookupMessage: MessageLookup;
  // secret -> caller name (auth.parseTokens). Empty => API disabled.
  tokens: Map<string, string>;
  // Users that act-for-user callers may represent (auth.parseActingUsers).
  actingUsers: Set<string>;
}

type AuthedRequest = Request & { caller?: Caller; actingUserId?: string | null };

const isoOrNull = (v: unknown): string | null | false => {
  if (typeof v !== "string" || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? false : d.toISOString();
};

export function memoryRouter(deps: MemoryRouterDeps): Router {
  const router = Router();

  // Every /memory route is authenticated - reads expose personal facts too.
  //   503 no tokens configured (fails closed)
  //   401 missing/unknown token
  //   403 X-Amy-User-Id from a caller not allowed to act for users, or for
  //       a user not on MEMORY_ACTING_USERS
  router.use((req: AuthedRequest, res: Response, next) => {
    if (deps.tokens.size === 0) return res.status(503).json({ error: "memory API disabled: MEMORY_API_TOKENS not configured" });
    const caller = authenticate(deps.tokens, req.header("authorization"));
    if (!caller) return res.status(401).json({ error: "missing or invalid API token" });
    const userHeader = req.header("x-amy-user-id")?.trim() || null;
    if (userHeader && !caller.policy.actForUsers) {
      return res.status(403).json({ error: `caller '${caller.name}' may not act for a user` });
    }
    if (userHeader && !USER_ID_RE.test(userHeader)) return res.status(400).json({ error: "invalid X-Amy-User-Id" });
    // Authentication != authorization: the caller must also be allowed to
    // represent THIS user.
    if (userHeader && !deps.actingUsers.has(userHeader)) {
      return res.status(403).json({ error: `caller '${caller.name}' is not authorized to act for user '${userHeader}'` });
    }
    req.caller = caller;
    req.actingUserId = userHeader;
    next();
  });

  // POST /memory/proposals - the single write entry point. See
  // docs/memory-engine-write-api.md for the contract and audit guarantees.
  //   200 applied/partial/rejected (per-item outcomes + statuses in the body)
  //   400 malformed envelope            (not logged)
  //   403 source type not allowed for this caller (not logged), or a
  //       human_correction claim that failed verification (LOGGED)
  //   409 idempotency key reused by this caller with a different request,
  //       or a stale expectedVersion (whole proposal rolled back, LOGGED)
  //   422 rolled back by a constraint   (LOGGED in a separate transaction)
  router.post("/proposals", async (req: AuthedRequest, res: Response) => {
    try {
      const result = await submitProposal(deps.getPool(), deps.lookupMessage, req.caller!, req.actingUserId ?? null, req.body);
      res.status(200).json(result);
    } catch (e) {
      if (e instanceof ProposalError) return res.status(400).json({ error: e.message });
      if (e instanceof SourceNotAllowedError) return res.status(403).json({ error: e.message });
      if (e instanceof ProvenanceRefusedError) return res.status(403).json(e.response);
      if (e instanceof IdempotencyConflictError) return res.status(409).json({ error: e.message });
      if (e instanceof VersionConflictError) return res.status(409).json(e.response);
      if (e instanceof ProposalRejectedError) return res.status(422).json(e.response);
      console.error("memory proposal failed:", e);
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // POST /memory/entities/merge - human-approved merge (merge.ts).
  //   200 merged; 400 malformed; 403 not verified human authority (LOGGED);
  //   404 entity missing, 409 transfer conflicts / already merged,
  //   422 invalid merge (all LOGGED); 409 idempotency key reuse.
  router.post("/entities/merge", async (req: AuthedRequest, res: Response) => {
    try {
      res.status(200).json(await submitMerge(deps.getPool(), deps.lookupMessage, req.caller!, req.actingUserId ?? null, req.body));
    } catch (e) {
      if (e instanceof ProposalError) return res.status(400).json({ error: e.message });
      if (e instanceof SourceNotAllowedError) return res.status(403).json({ error: e.message });
      if (e instanceof MergeRefusedError) return res.status(e.httpStatus).json(e.response);
      if (e instanceof IdempotencyConflictError) return res.status(409).json({ error: e.message });
      console.error("memory merge failed:", e);
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // GET /memory/health - write-path observability. auditFailures counts
  // rejections whose audit write failed since process start.
  router.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true, auditFailures: auditFailureCount() });
  });

  // GET /memory/entities/resolve?name=&type= - read-only candidates, the
  // same deterministic lookup the write path uses.
  router.get("/entities/resolve", async (req: Request, res: Response) => {
    const name = typeof req.query.name === "string" ? req.query.name.trim() : "";
    if (!name) return res.status(400).json({ error: "name is required" });
    const type = typeof req.query.type === "string" ? normalizeType(req.query.type) : null;
    try {
      res.json(await resolveEntity(deps.getPool(), name, type, (req as AuthedRequest).actingUserId ?? null));
    } catch (e) {
      console.error("entity resolve failed:", e);
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // GET /memory/entities/:id/context?asOf=|knownAt=&includeProposed=true
  //   default  current accepted facts (every row carries its status)
  //   asOf     valid time: what was true in the world at T
  //   knownAt  transaction time: what Amy believed was current at T
  router.get("/entities/:id/context", async (req: Request, res: Response) => {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: "id must be a uuid" });
    const asOf = isoOrNull(req.query.asOf);
    const knownAt = isoOrNull(req.query.knownAt);
    if (asOf === false || knownAt === false) return res.status(400).json({ error: "asOf/knownAt must be ISO dates" });
    if (asOf && knownAt) return res.status(400).json({ error: "use asOf or knownAt, not both" });
    // Relations belong to a user; without one there is nothing to show.
    const userId = (req as AuthedRequest).actingUserId;
    if (!userId) return res.status(400).json({ error: "X-Amy-User-Id is required: relations are per user" });
    try {
      const ctx = await getEntityContext(deps.getPool(), req.params.id, userId, {
        asOf,
        knownAt,
        includeProposed: req.query.includeProposed === "true",
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
      if (!ctx) return res.status(404).json({ error: "entity not found" });
      res.json(ctx);
    } catch (e) {
      console.error("entity context failed:", e);
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  return router;
}
