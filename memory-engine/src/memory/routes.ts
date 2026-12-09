import { Router, type Request, type Response } from "express";
import { Pool } from "pg";
import "../pg-types.js";
import type { Config } from "../config.js";
import { ProposalError, normalizeProposal, normalizeType } from "./proposal.js";
import {
  IdempotencyConflictError,
  ProposalRejectedError,
  applyProposal,
  getEntityContext,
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

export function memoryRouter(getPool: () => Pool): Router {
  const router = Router();

  // POST /memory/proposals - the single write entry point. See
  // docs/memory-engine-write-api.md for the request/response contract.
  //   200 applied/partial/rejected (per-item outcomes in the body)
  //   400 malformed envelope, 409 idempotency key reused with a different
  //   body, 422 rolled back by a constraint (recorded in the audit log)
  router.post("/proposals", async (req: Request, res: Response) => {
    let proposal;
    try {
      proposal = normalizeProposal(req.body);
    } catch (e) {
      if (e instanceof ProposalError) return res.status(400).json({ error: e.message });
      throw e;
    }
    try {
      const result = await applyProposal(getPool(), proposal, req.body);
      res.status(200).json(result);
    } catch (e) {
      if (e instanceof IdempotencyConflictError) return res.status(409).json({ error: e.message });
      if (e instanceof ProposalRejectedError) return res.status(422).json(e.response);
      console.error("memory proposal failed:", e);
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // GET /memory/entities/resolve?name=&type= - read-only candidates, the
  // same deterministic lookup the write path uses.
  router.get("/entities/resolve", async (req: Request, res: Response) => {
    const name = typeof req.query.name === "string" ? req.query.name.trim() : "";
    if (!name) return res.status(400).json({ error: "name is required" });
    const type = typeof req.query.type === "string" ? normalizeType(req.query.type) : null;
    try {
      res.json({ candidates: await resolveEntity(getPool(), name, type) });
    } catch (e) {
      console.error("entity resolve failed:", e);
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // GET /memory/entities/:id/context?asOf=&includeProposed=true - the
  // entity plus its one-hop relations (current view, or point-in-time).
  router.get("/entities/:id/context", async (req: Request, res: Response) => {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: "id must be a uuid" });
    const asOf = typeof req.query.asOf === "string" ? req.query.asOf : null;
    if (asOf && Number.isNaN(new Date(asOf).getTime())) return res.status(400).json({ error: "asOf must be an ISO date" });
    try {
      const ctx = await getEntityContext(getPool(), req.params.id, {
        asOf: asOf ? new Date(asOf).toISOString() : null,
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
