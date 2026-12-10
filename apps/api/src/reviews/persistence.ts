import type { Knex } from "knex";
import type { IntegrationScopeColumns } from "../persistence/integration-scope";

export const reviewQueue = "default";
export type ReviewStatus = "OPEN" | "CLAIMED" | "RESOLVED" | "CANCELLED";
export type ReviewAction =
  "CLAIMED" | "RENEWED" | "RELEASED" | "EXPIRED" | "RESOLVED" | "CANCELLED";

export function lockAssessmentDecision(trx: Knex.Transaction, id: string) {
  return trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [
    JSON.stringify(["assessment-processing", id]),
  ]);
}

export function cases(trx: Knex.Transaction, scope: IntegrationScopeColumns) {
  return trx("public.review_case").where({ ...scope, queue: reviewQueue });
}

export function reviewAction(
  trx: Knex.Transaction,
  scope: IntegrationScopeColumns,
  id: string,
  action: ReviewAction,
  fence: number,
  actor?: string,
  result?: { decision: "APPROVE" | "DECLINE"; justification: string },
) {
  return trx("public.review_action").insert({
    ...scope,
    assessment_id: id,
    action,
    fence,
    actor_subject: actor ?? null,
    ...result,
  });
}

export async function openReview(
  trx: Knex.Transaction,
  scope: IntegrationScopeColumns,
  id: string,
  priority: number,
  evidence: object,
) {
  const result = trx("public.assessment_result").where({
    ...scope,
    assessment_id: id,
  });
  await trx("public.review_case").insert({
    ...scope,
    assessment_id: id,
    priority,
    initial_evidence: evidence,
    opened_at: result.clone().select("decided_at"),
    sla_at: result
      .clone()
      .select(trx.raw("decided_at + interval '15 minutes'")),
  });
}

export async function cancelReview(
  trx: Knex.Transaction,
  scope: IntegrationScopeColumns,
  id: string,
) {
  const [closed] = await cases(trx, scope)
    .where("assessment_id", id)
    .whereIn("state", ["OPEN", "CLAIMED"])
    .update({
      state: "CANCELLED",
      fence: trx.raw("fence + 1"),
      owner_subject: null,
      lease_until: null,
    })
    .returning<{ fence: string }[]>("fence");
  if (closed)
    await reviewAction(trx, scope, id, "CANCELLED", Number(closed.fence));
}
