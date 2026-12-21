// Trims an API snapshot down to the fields actually consumed by `site/` and `scripts/ops/site-snapshot-source.ts`.
// Pure helper (no I/O) run once under Bun in `scripts/site/build.ts` so Node 22 Astro worker shards never have to
// read a >512 MiB JSON string into V8 (ERR_STRING_TOO_LONG).

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function trimLease(item: unknown, hasReviewRecordedAt: boolean): unknown {
  if (!isRecord(item)) return item;
  const {
    slot: _slot,
    hard_deadline: _hardDeadline,
    points_locked: _pointsLocked,
    public_reason: _publicReason,
    last_heartbeat_at,
    expires_at,
    extensions_used,
    submissions,
    agent_declared,
    notes,
    reserved_ids,
    ...base
  } = item;

  if (!hasReviewRecordedAt && reserved_ids !== undefined) {
    base.reserved_ids = reserved_ids;
  }

  if (item.state === "active") {
    if (last_heartbeat_at !== undefined) base.last_heartbeat_at = last_heartbeat_at;
    if (expires_at !== undefined) base.expires_at = expires_at;
    if (extensions_used !== undefined) base.extensions_used = extensions_used;
    if (submissions !== undefined) base.submissions = submissions;
    if (isRecord(agent_declared)) {
      const compactAgent: Record<string, unknown> = {};
      if (agent_declared.tool !== undefined) compactAgent.tool = agent_declared.tool;
      if (agent_declared.model !== undefined) compactAgent.model = agent_declared.model;
      if (agent_declared.autonomy !== undefined) compactAgent.autonomy = agent_declared.autonomy;
      base.agent_declared = compactAgent;
    } else if (agent_declared !== undefined) {
      base.agent_declared = agent_declared;
    }
    if (Array.isArray(notes)) {
      // `site/src/lib/dashboard.ts` only reads `(l.notes ?? []).length` on active leases.
      base.notes = notes.map(() => ({ type: "", at: "", content: "" }));
    }
  }

  return base;
}

function trimExecutionAttestation(item: unknown): unknown {
  if (!isRecord(item)) return item;
  const { log_excerpt: _logExcerpt, delivery_key: _deliveryKey, ...rest } = item;
  return rest;
}

function trimCitation(item: unknown): unknown {
  if (!isRecord(item)) return item;
  const { check: _check, note: _note, ...rest } = item;
  return rest;
}

function trimDesignation(item: unknown): unknown {
  if (!isRecord(item)) return item;
  const { cost_usd: _costUsd, kind: _kind, automatic: _automatic, citations, prover_verification, ...rest } = item;
  if (Array.isArray(citations)) {
    rest.citations = citations.map(trimCitation);
  } else if (citations !== undefined) {
    rest.citations = citations;
  }
  if (isRecord(prover_verification)) {
    const { by: _by, evidence: _evidence, ...pvRest } = prover_verification;
    rest.prover_verification = pvRest;
  } else if (prover_verification !== undefined) {
    rest.prover_verification = prover_verification;
  }
  return rest;
}

function trimAuditEntry(item: unknown): unknown {
  if (!isRecord(item)) return item;
  const { prev_hash: _prevHash, request_id: _requestId, ...rest } = item;
  return rest;
}

function trimMirrorPublication(item: unknown): unknown {
  if (!isRecord(item)) return item;
  const {
    mirror_key: _mirrorKey,
    branch: _branch,
    published_at: _publishedAt,
    updated_at: _updatedAt,
    ...rest
  } = item;
  return rest;
}

function trimMirrorFeedback(item: unknown): unknown {
  if (!isRecord(item)) return item;
  const {
    mirror_key: _mirrorKey,
    mirror_repo: _mirrorRepo,
    github_number: _githubNumber,
    labels: _labels,
    created_at: _createdAt,
    ...rest
  } = item;
  return rest;
}

function trimPerson(item: unknown): unknown {
  if (!isRecord(item)) return item;
  if (!isRecord(item.throughput)) return item;
  const { limits: _limits, ...tpRest } = item.throughput;
  return { ...item, throughput: tpRest };
}

function trimTask(item: unknown): unknown {
  if (!isRecord(item)) return item;
  const { flagged: _flagged, ...rest } = item;
  return rest;
}

/**
 * Returns a compact copy of a parsed API snapshot preserving every field read by `site/` and
 * `scripts/ops/site-snapshot-source.ts`, while stripping `follow_ups` and unused sub-fields.
 */
export function trimSnapshotForSite<T>(raw: T): T {
  if (!isRecord(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };
  delete out.follow_ups;
  const hasReviewRecordedAt = isRecord(raw.review_recorded_at);

  if (Array.isArray(raw.leases)) {
    out.leases = raw.leases.map((item) => trimLease(item, hasReviewRecordedAt));
  }
  if (Array.isArray(raw.execution_attestations)) {
    out.execution_attestations = raw.execution_attestations.map(trimExecutionAttestation);
  }
  if (Array.isArray(raw.designations)) {
    out.designations = raw.designations.map(trimDesignation);
  }
  if (Array.isArray(raw.audit)) {
    out.audit = raw.audit.map(trimAuditEntry);
  }
  if (isRecord(raw.mirrors)) {
    const trimmedMirrors: Record<string, unknown> = { ...raw.mirrors };
    if (Array.isArray(raw.mirrors.publications)) {
      trimmedMirrors.publications = raw.mirrors.publications.map(trimMirrorPublication);
    }
    if (Array.isArray(raw.mirrors.feedback)) {
      trimmedMirrors.feedback = raw.mirrors.feedback.map(trimMirrorFeedback);
    }
    out.mirrors = trimmedMirrors;
  }
  if (Array.isArray(raw.people)) {
    out.people = raw.people.map(trimPerson);
  }
  if (Array.isArray(raw.tasks)) {
    out.tasks = raw.tasks.map(trimTask);
  }

  return out as T;
}
