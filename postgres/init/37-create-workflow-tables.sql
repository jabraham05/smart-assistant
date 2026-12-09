-- Only runs against a fresh, empty postgres-data volume (docker-entrypoint-initdb.d
-- behavior). This volume already exists, so apply it manually instead:
--   docker compose exec -i postgres psql -U assistant -d events < postgres/init/37-create-workflow-tables.sql
\connect events

-- POC 1 (declarative workflow), per docs/poc1-declarative-workflow-implementation-plan.md.
-- Four durable record types backing the universal execution controller's
-- minimal workflow slice. See docs/universal-execution-autonomy-architecture.md
-- for the lifecycle/permission/controller design these implement.

-- A workflow's declarative shape: what capabilities/operations it calls and
-- their dependencies. Reusable and versioned - a definition version bump
-- never retroactively changes what an already-dispatched step was executed
-- under (workflow_steps pins its own contract_version independently, below).
CREATE TABLE workflow_definitions (
  workflow_id  TEXT NOT NULL,
  version      TEXT NOT NULL,
  steps        JSONB NOT NULL,  -- [{step_id, capability_id, operation_id, contract_version, depends_on: []}]
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workflow_id, version)
);

-- One actual run of a workflow definition. execution_id is a distinct
-- identity from workflow_id - never reused as an invocation/execution
-- identity, per the implementation plan's refinement on execution identity.
CREATE TABLE workflow_executions (
  execution_id        UUID PRIMARY KEY,
  workflow_id         TEXT NOT NULL,
  definition_version  TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'running',
    -- running | blocked | awaiting_reconciliation | awaiting_approval | failed | completed | cancelled
  started_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at             TIMESTAMPTZ,
  FOREIGN KEY (workflow_id, definition_version) REFERENCES workflow_definitions (workflow_id, version)
);
CREATE INDEX workflow_executions_workflow_id_idx ON workflow_executions (workflow_id);

-- Per-step lifecycle state. One row per step per execution, so parallel
-- steps have fully independent records (one step's failure must never
-- overwrite or discard another step's successful result).
CREATE TABLE workflow_steps (
  execution_id      UUID NOT NULL REFERENCES workflow_executions (execution_id) ON DELETE CASCADE,
  step_id           TEXT NOT NULL,
  capability_id     TEXT NOT NULL,
  operation_id      TEXT NOT NULL,
  contract_version  TEXT NOT NULL,  -- pinned independently of the workflow definition's own version
  invocation_id     UUID,
  external_task_id  TEXT,           -- e.g. growth_research_request's opportunityId; persisted once, never re-derived
  state             TEXT NOT NULL DEFAULT 'required',
    -- required | attempted | dispatch_intent | dispatched | completed | verified
  verification_outcome TEXT,        -- success | failure | unknown
  result            JSONB,
  error             TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (execution_id, step_id)
);
CREATE INDEX workflow_steps_invocation_id_idx ON workflow_steps (invocation_id);

-- Persistent gap record (the architecture document's gap model). Keyed by
-- the unresolved requirement, not by the individual check that most
-- recently observed it still open - a repeated status check updates the
-- existing row rather than inserting a new gap_id.
CREATE TABLE gap_records (
  gap_id                     UUID PRIMARY KEY,
  requirement_id             TEXT NOT NULL,
  supporting_evidence_refs   JSONB NOT NULL DEFAULT '[]'::jsonb,
  expected_information       TEXT,
  attempted_actions          JSONB NOT NULL DEFAULT '[]'::jsonb,
  resolution_condition       TEXT,
  status                     TEXT NOT NULL DEFAULT 'open',  -- open | resolved | inconclusive | escalated
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX gap_records_requirement_id_idx ON gap_records (requirement_id);
