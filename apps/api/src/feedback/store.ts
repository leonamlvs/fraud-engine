import { createHash } from "node:crypto";
import type { Knex } from "knex";
import { AssessmentProblem } from "../assessments/input";
import {
  withIntegrationTransaction,
  type IntegrationScope,
} from "../persistence/integration-scope";
import type { Feedback, parseFeedbackWindow } from "./input";

function conflict() {
  return new AssessmentProblem(409, "FEEDBACK_CONFLICT");
}

type Cohort = {
  asOf: Date;
  total: number;
  matured: number;
  labeled: number;
  conflicting: number;
  approved: number;
  declined: number;
  initialApproved: number;
  initialDeclined: number;
  initialReview: number;
  pendingReview: number;
  maturedApproved: number;
  maturedDeclined: number;
  maturedPendingReview: number;
  labeledPendingReview: number;
  disputed: number;
  lostDisputes: number;
  tp: number;
  fp: number;
  tn: number;
  fn: number;
};
function rate(numerator: number, denominator: number) {
  return { value: denominator ? numerator / denominator : null, denominator };
}

export function createFeedbackStore(db: Knex) {
  return {
    record(
      context: IntegrationScope,
      idempotencyKey: string,
      command: Feedback,
    ) {
      const hash = createHash("sha256")
        .update(JSON.stringify(command))
        .digest("hex");
      return withIntegrationTransaction(db, context, async (trx, scope) => {
        const claim = { ...scope, idempotency_key: idempotencyKey };
        const request = trx("public.feedback_request");
        const [newKey] = await request
          .clone()
          .insert({ ...claim, canonical_hash: hash })
          .onConflict(Object.keys(claim))
          .ignore()
          .returning("idempotency_key");

        const response = {
          externalFeedbackId: command.externalFeedbackId,
          revision: command.revision,
        };
        if (!newKey) {
          const existing = await request.where(claim).first("canonical_hash");
          if (existing?.canonical_hash !== hash) throw conflict();
          return response;
        }

        const snapshot = await trx("public.assessment_snapshot as s")
          .join(
            "public.assessment_acceptance as a",
            "s.assessment_id",
            "a.assessment_id",
          )
          .where("s.assessment_id", command.assessmentId)
          .whereRaw(
            "date_trunc('milliseconds', a.accepted_at) <= ?::timestamptz AND ?::timestamptz <= clock_timestamp() + interval '1 minute'",
            [command.observedAt, command.observedAt],
          )
          .first<{
            payload: { payments: { paymentId: string; amountMinor: number }[] };
          }>("s.payload");
        if (!snapshot)
          throw new AssessmentProblem(404, "FEEDBACK_ASSESSMENT_NOT_FOUND");
        if (command.paymentRef !== null) {
          const part = snapshot.payload.payments.find(
            (payment) => payment.paymentId === command.paymentRef,
          );
          if (
            !part ||
            (command.kind === "DISPUTE" &&
              command.dispute.amountMinor > part.amountMinor)
          )
            throw new AssessmentProblem(422, "FEEDBACK_PAYMENT_INVALID");
        }

        const identity = { ...scope, external_id: command.externalFeedbackId };
        const sources = trx("public.feedback_source");
        await sources
          .clone()
          .insert({
            ...identity,
            assessment_id: command.assessmentId,
            payment_ref: command.paymentRef,
            kind: command.kind,
          })
          .onConflict(Object.keys(identity))
          .ignore();
        const source = await sources
          .where(identity)
          .first("assessment_id", "payment_ref", "kind");
        if (
          source?.assessment_id !== command.assessmentId ||
          source.payment_ref !== command.paymentRef ||
          source.kind !== command.kind
        )
          throw conflict();

        const revision = { ...identity, revision: command.revision };
        const revisions = trx("public.feedback_revision");
        const [inserted] = await revisions
          .clone()
          .insert({
            ...revision,
            observed_at: command.observedAt,
            content: command,
            canonical_hash: hash,
          })
          .onConflict(Object.keys(revision))
          .ignore()
          .returning("revision");
        if (
          !inserted &&
          (await revisions.where(revision).first("canonical_hash"))
            ?.canonical_hash !== hash
        )
          throw conflict();
        return response;
      });
    },

    analytics(
      context: IntegrationScope,
      window: ReturnType<typeof parseFeedbackWindow>,
      asOf?: Date,
    ) {
      return withIntegrationTransaction(db, context, async (trx) => {
        const {
          rows: [cohort],
        } = await trx.raw<{ rows: Cohort[] }>(
          `
          WITH clock AS (SELECT coalesce(?::timestamptz, statement_timestamp()) AS now), eligible AS (
            SELECT acceptance.assessment_id, result.status, result.decision,
              acceptance.accepted_at <= clock.now - (? * interval '1 day') AS mature,
              initial.payload->>'decision' AS initial_decision,
              coalesce(labels.label_count, 0) AS label_count, labels.label,
              coalesce(labels.disputed, false) AS disputed, coalesce(labels.lost, false) AS lost
            FROM public.assessment_acceptance acceptance
            CROSS JOIN clock
            LEFT JOIN public.assessment_result result USING (assessment_id)
            LEFT JOIN LATERAL (
              SELECT message.payload FROM public.outbox message
              WHERE message.assessment_id = acceptance.assessment_id AND message.type = 'risk.decision.v1'
              ORDER BY message.aggregate_version LIMIT 1
            ) initial ON true
            LEFT JOIN LATERAL (
              SELECT count(DISTINCT effective.content->>'label') AS label_count,
                min(effective.content->>'label') AS label,
                bool_or(source.kind = 'DISPUTE') AS disputed,
                bool_or(source.kind = 'DISPUTE' AND effective.content#>>'{dispute,status}' = 'LOST') AS lost
              FROM public.feedback_source source
              JOIN LATERAL (
                SELECT revision.content FROM public.feedback_revision revision
                WHERE revision.external_id = source.external_id AND revision.observed_at <= clock.now
                ORDER BY revision.revision DESC LIMIT 1
              ) effective ON true
              WHERE source.assessment_id = acceptance.assessment_id
            ) labels ON true
            WHERE acceptance.accepted_at > clock.now - (? * interval '1 day')
              AND acceptance.accepted_at <= clock.now
          )
          SELECT (SELECT now FROM clock) AS "asOf",
            count(*)::int AS total,
            count(*) FILTER (WHERE mature)::int AS matured,
            count(*) FILTER (WHERE mature AND label_count = 1)::int AS labeled,
            count(*) FILTER (WHERE mature AND label_count > 1)::int AS conflicting,
            count(*) FILTER (WHERE status = 'COMPLETED' AND decision = 'APPROVE')::int AS approved,
            count(*) FILTER (WHERE status = 'COMPLETED' AND decision = 'DECLINE')::int AS declined,
            count(*) FILTER (WHERE initial_decision = 'APPROVE')::int AS "initialApproved",
            count(*) FILTER (WHERE initial_decision = 'DECLINE')::int AS "initialDeclined",
            count(*) FILTER (WHERE initial_decision = 'REVIEW')::int AS "initialReview",
            count(*) FILTER (WHERE status = 'AWAITING_REVIEW')::int AS "pendingReview",
            count(*) FILTER (WHERE mature AND status = 'COMPLETED' AND decision = 'APPROVE')::int AS "maturedApproved",
            count(*) FILTER (WHERE mature AND status = 'COMPLETED' AND decision = 'DECLINE')::int AS "maturedDeclined",
            count(*) FILTER (WHERE mature AND status = 'AWAITING_REVIEW')::int AS "maturedPendingReview",
            count(*) FILTER (WHERE mature AND label_count = 1 AND status = 'AWAITING_REVIEW')::int AS "labeledPendingReview",
            count(*) FILTER (WHERE disputed)::int AS disputed,
            count(*) FILTER (WHERE lost)::int AS "lostDisputes",
            count(*) FILTER (WHERE mature AND label_count = 1 AND status = 'COMPLETED' AND decision = 'DECLINE' AND label = 'FRAUD')::int AS tp,
            count(*) FILTER (WHERE mature AND label_count = 1 AND status = 'COMPLETED' AND decision = 'DECLINE' AND label = 'LEGITIMATE')::int AS fp,
            count(*) FILTER (WHERE mature AND label_count = 1 AND status = 'COMPLETED' AND decision = 'APPROVE' AND label = 'LEGITIMATE')::int AS tn,
            count(*) FILTER (WHERE mature AND label_count = 1 AND status = 'COMPLETED' AND decision = 'APPROVE' AND label = 'FRAUD')::int AS fn
          FROM eligible
        `,
          [asOf ?? null, window.maturityDays, window.days],
        );
        if (!cohort) throw new Error("Feedback analytics unavailable");
        const {
          tp,
          fp,
          tn,
          fn,
          maturedApproved,
          maturedDeclined,
          maturedPendingReview,
          labeledPendingReview,
          ...counts
        } = cohort;
        return {
          ...window,
          ...counts,
          unlabeledMatured:
            counts.matured - counts.labeled - counts.conflicting,
          confusionMatrix: { tp, fp, tn, fn },
          labelCoverage: rate(counts.labeled, counts.matured),
          binaryCoverage: rate(tp + fp + tn + fn, counts.matured),
          coverageByDecision: {
            approved: rate(tn + fn, maturedApproved),
            declined: rate(tp + fp, maturedDeclined),
            pendingReview: rate(labeledPendingReview, maturedPendingReview),
          },
          falsePositiveRate: rate(fp, fp + tn),
          falseNegativeRate: rate(fn, fn + tp),
          precision: rate(tp, tp + fp),
          recall: rate(tp, tp + fn),
        };
      });
    },
  };
}
export type FeedbackStore = ReturnType<typeof createFeedbackStore>;
