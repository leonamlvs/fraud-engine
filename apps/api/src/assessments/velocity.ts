import { createHash } from "node:crypto";
import type { Knex } from "knex";
import type { IntegrationScopeColumns } from "../persistence/integration-scope";

export async function recordVelocity(
  trx: Knex.Transaction,
  scope: IntegrationScopeColumns,
  assessmentId: string,
  customerRef: string,
) {
  const subjectHash = createHash("sha256").update(customerRef).digest("hex");
  const identity = [
    scope.tenant_id,
    scope.session_id,
    scope.generation,
    scope.integration_id,
    subjectHash,
  ];
  await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [
    JSON.stringify(["assessment-velocity", ...identity]),
  ]);
  // Keep microsecond precision and compare the cutoff tuple inside PostgreSQL.
  const {
    rows: [row],
  } = await trx.raw<{ rows: [{ count: string }] }>(
    `
    WITH measured AS (SELECT clock_timestamp() AS observed_at),
    prior AS (
      SELECT accepted_at, accepted_seq FROM public.velocity_occurrence
      WHERE tenant_id = ? AND session_id = ? AND generation = ? AND integration_id = ? AND subject_hash = ?
      ORDER BY accepted_at DESC, accepted_seq DESC LIMIT 1
    ),
    cutoff AS (
      INSERT INTO public.velocity_occurrence
        (tenant_id, session_id, generation, integration_id, subject_hash, assessment_id, accepted_at, accepted_seq, observed_at)
      SELECT ?, ?, ?, ?, ?, ?, greatest(measured.observed_at, prior.accepted_at),
        coalesce(prior.accepted_seq, 0) + 1, measured.observed_at
      FROM measured LEFT JOIN prior ON true
      RETURNING tenant_id, session_id, generation, integration_id, subject_hash, accepted_at, accepted_seq
    )
    SELECT (count(*) + 1)::text AS count
    FROM cutoff
    JOIN public.velocity_occurrence AS earlier USING (tenant_id, session_id, generation, integration_id, subject_hash)
    WHERE earlier.accepted_at > cutoff.accepted_at - interval '1 hour'
      AND (earlier.accepted_at, earlier.accepted_seq) < (cutoff.accepted_at, cutoff.accepted_seq)
  `,
    [...identity, ...identity, assessmentId],
  );
  // The data-modifying CTE is not visible to its sibling scan. +1 accounts for the new occurrence.
  return Number(row.count);
}
