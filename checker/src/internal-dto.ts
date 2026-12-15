// Shared internal Task API DTOs (api/src/{app,ops,internal}.ts <-> infra/lambdas/lib/task-api.ts).
// Single source of truth for the /internal/* wire shapes (ADR 5014, ADR 5022).

export interface LeaseVerifyResult {
  lease: string;
  valid: boolean;
  reason: string;
  state?: string;
  in_grace?: boolean;
  holder?: number;
  holder_tier?: string;
  kind?: string;
  task?: string;
  reserved_ids?: string[];
  /**
   * Every ID reserved by the lease's holder, under any lease or none (issue 1166). The gate fails a PR that adds a
   * record whose sequential ID is in neither list. Absent from an API older than this field: the gate skips the check.
   */
  holder_reserved_ids?: string[];
  /**
   * The lease's task subject (e.g. `FND-000123`, `FND-000123#escalation`, `GRV-000042`) and round, when the task has
   * one. The gate binds a review PR to them, so a review lease cannot review a different record or round.
   */
  subject?: string | null;
  subject_round?: number | null;
}

export interface HeldIdsResult {
  holder: number;
  reserved_ids: string[];
}

export interface QuotaRequest {
  job_id: string;
  person: number;
  job_type?: string;
  pr?: number;
  head_sha?: string;
}

export interface QuotaResult {
  job_id: string;
  allowed: boolean;
  reason: string;
  remaining: number;
  replayed?: boolean;
}

export interface ApproverInvolvementRequest {
  pr: number;
  author: number;
  approvers: number[];
  co_authors?: number[];
}

export interface ApproverInvolvement {
  user_id: number;
  known: boolean;
  tier: string;
  maintainer: boolean;
  /** What the gate reads. `reviewed-author-twice-in-30d` alone does not set it while the per-author cap is off (ADR 0032, ADR 5014). */
  involved: boolean;
  /** Every reason found, including ones that are information only. */
  reasons: string[];
}

export interface ApproverInvolvementResult {
  pr: number;
  authors: number[];
  approvers: ApproverInvolvement[];
}

export interface ReassignableLeaseInfo {
  id: string;
  task: string;
  slot: number;
  kind: string;
  state: "expired" | "released";
  reassigned: boolean;
  release_reason: string | null;
  ended_at: string | null;
}

export interface ReassignablePage {
  leases: ReassignableLeaseInfo[];
  next_after: string | null;
}

export interface OrchestratorCredentialResponse {
  delivery?: string;
  access_token: string;
  expires_at: string;
  session_id: string;
}
