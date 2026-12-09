import { randomUUID } from "node:crypto";
import { context, propagation, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import type { Knex } from "knex";
import {
  acceptAssessment,
  type ValidatedAssessment,
} from "../persistence/assessment-acceptance";
import {
  type IntegrationScope,
  type IntegrationScopeColumns,
  withIntegrationTransaction,
} from "../persistence/integration-scope";
import { enqueueAssessmentMessage } from "../persistence/transactional-messaging";
import { AssessmentProblem } from "./input";
import { evaluate, parsePolicy } from "./policy";
import { pipelineVersion, syntheticDeviceScore } from "./policy-v1";
import { recordVelocity } from "./velocity";

type Correlation = {
  assessmentId: string;
  requestId: string;
  externalOrderId: string;
  orderVersion: number;
  tenantId: string;
  demoSessionId: string | null;
  demoGenerationId: number | null;
};
type Acceptance = {
  assessment_id: string;
  request_id: string;
  external_order_id: string;
  order_version: string;
  tenant_id: string;
  session_id: string;
  generation: string;
};
type Outcome = {
  status: "AWAITING_REVIEW" | "COMPLETED" | "ERROR";
  decision: "APPROVE" | "REVIEW" | "DECLINE" | null;
  score: number | null;
  reason_codes: string[];
  explanation: Record<string, unknown>;
};

function correlation(row: Acceptance): Correlation {
  const generation = Number(row.generation);
  return {
    assessmentId: row.assessment_id,
    requestId: row.request_id,
    externalOrderId: row.external_order_id,
    orderVersion: Number(row.order_version),
    tenantId: row.tenant_id,
    demoSessionId: generation ? row.session_id : null,
    demoGenerationId: generation || null,
  };
}

function traceHeader() {
  const headers: Record<string, string> = {};
  propagation.inject(context.active(), headers);
  return headers.traceparent;
}

async function publishResult(
  trx: Knex.Transaction,
  scope: IntegrationScopeColumns,
  details: Correlation,
  outcome: Outcome,
) {
  const [saved] = await trx("public.assessment_result")
    .insert({
      ...scope,
      assessment_id: details.assessmentId,
      decision_version: 1,
      ...outcome,
    })
    .returning<{ decided_at: Date }[]>("decided_at");
  if (!saved) throw new Error("Decision persistence failed");
  const eventId = randomUUID();
  await enqueueAssessmentMessage(trx, scope, {
    messageId: eventId,
    assessmentId: details.assessmentId,
    type: "risk.decision.v1",
    schemaVersion: 1,
    aggregateVersion: 2,
    correlationId: details.requestId,
    traceparent: traceHeader(),
    destinations: ["fe.callback.deliver.v1"],
    payload: {
      schemaVersion: 1,
      eventId,
      type: "risk.decision.v1",
      ...details,
      status: outcome.status,
      decision: outcome.decision,
      decisionVersion: 1,
      reasonCodes: outcome.reason_codes,
      occurredAt: saved.decided_at.toISOString(),
    },
  });
}

async function lockAssessment(
  trx: Knex.Transaction,
  assessmentId: string,
  wait: boolean,
) {
  const sql = wait
    ? "SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked"
    : "SELECT pg_try_advisory_xact_lock(hashtextextended(?, 0)) AS locked";
  const {
    rows: [row],
  } = await trx.raw<{ rows: [{ locked: boolean }] }>(sql, [
    JSON.stringify(["assessment-processing", assessmentId]),
  ]);
  return row.locked;
}

function technicalError(
  reason: string,
  details: Record<string, unknown> = {},
): Outcome {
  return {
    status: "ERROR",
    decision: null,
    score: null,
    reason_codes: ["ASSESSMENT_ERROR"],
    explanation: { ...details, error: reason },
  };
}

export function createAssessmentStore(db: Knex) {
  const tracer = trace.getTracer("fraud-engine.assessments");
  return {
    async create(
      scope: IntegrationScope,
      key: string,
      payload: ValidatedAssessment,
    ) {
      function details(id: string): Correlation {
        return {
          assessmentId: id,
          requestId: payload.requestId,
          externalOrderId: payload.externalOrderId,
          orderVersion: payload.orderVersion,
          tenantId: scope.tenantId,
          demoSessionId: scope.demo?.sessionId ?? null,
          demoGenerationId: scope.demo?.generation ?? null,
        };
      }
      const accepted = await acceptAssessment(
        db,
        {
          ...scope,
          payload,
          idempotencyKey: key,
          expiresAt: new Date(Date.now() + 24 * 3600_000),
        },
        async (trx, acceptance, identity) => {
          const policy = await trx("public.assessment_policy_active as active")
            .join("public.assessment_policy_revision as revision", function () {
              this.on("revision.tenant_id", "=", "active.tenant_id").on(
                "revision.version",
                "=",
                "active.version",
              );
            })
            .where("active.tenant_id", identity.tenant_id)
            .first<{ version: string; definition: unknown }>(
              "revision.version",
              "revision.definition",
            );
          if (!policy)
            throw new AssessmentProblem(503, "ASSESSMENT_UNAVAILABLE");
          const definition = parsePolicy(policy.definition);
          const assessment_id = acceptance.assessmentId;
          const ordersLastHour = await recordVelocity(
            trx,
            identity,
            assessment_id,
            payload.customerRef,
          );
          const traceparent = traceHeader();
          await trx("public.assessment_snapshot").insert({
            ...identity,
            assessment_id,
            payload,
            policy_version: policy.version,
            policy_definition: definition,
            pipeline_version: pipelineVersion,
            orders_last_hour: ordersLastHour,
            traceparent,
            deadline_at: trx("public.assessment_acceptance")
              .where({ ...identity, assessment_id })
              .select(trx.raw("accepted_at + interval '10 seconds'")),
          });
          await enqueueAssessmentMessage(trx, identity, {
            messageId: randomUUID(),
            assessmentId: assessment_id,
            type: "assessment.received",
            schemaVersion: 1,
            aggregateVersion: 1,
            correlationId: payload.requestId,
            traceparent,
            payload: details(assessment_id),
            destinations: ["fe.assessment.execute.v1"],
          });
        },
        async (trx, acceptance, identity) => {
          const key = { ...identity, assessment_id: acceptance.assessmentId };
          if (
            await trx("public.assessment_snapshot")
              .where(key)
              .first("assessment_id")
          )
            return;
          await lockAssessment(trx, acceptance.assessmentId, true);
          if (
            await trx("public.assessment_result")
              .where(key)
              .first("assessment_id")
          )
            return;
          // The older acceptance primitive did not persist enough evidence to evaluate safely.
          await publishResult(
            trx,
            identity,
            details(acceptance.assessmentId),
            technicalError("SNAPSHOT_UNAVAILABLE"),
          );
        },
      );
      return { ...details(accepted.assessmentId), status: "RECEIVED" as const };
    },
    read(
      scope: IntegrationScope,
      selector:
        { id: string } | { externalOrderId: string; orderVersion: number },
    ) {
      return withIntegrationTransaction(db, scope, async (trx) => {
        const filter =
          "id" in selector
            ? { "accepted.assessment_id": selector.id }
            : {
                "accepted.external_order_id": selector.externalOrderId,
                "accepted.order_version": selector.orderVersion,
              };
        const row = await trx("public.assessment_acceptance as accepted")
          .leftJoin(
            "public.assessment_result as result",
            "result.assessment_id",
            "accepted.assessment_id",
          )
          .where(filter)
          .first<
            Acceptance & {
              status: Outcome["status"] | null;
              decision: Outcome["decision"];
              decision_version: number | null;
              reason_codes: string[] | null;
            }
          >(
            "accepted.*",
            "result.status",
            "result.decision",
            "result.decision_version",
            "result.reason_codes",
          );
        if (!row) return undefined;
        return {
          ...correlation(row),
          status: row.status ?? "RECEIVED",
          decision: row.decision,
          decisionVersion: row.decision_version,
          reasonCodes: row.reason_codes ?? [],
        };
      });
    },
    runNext(scope: IntegrationScope) {
      return withIntegrationTransaction(db, scope, async (trx, identity) => {
        const row = await trx("public.assessment_snapshot as snapshot")
          .join(
            "public.assessment_acceptance as accepted",
            "accepted.assessment_id",
            "snapshot.assessment_id",
          )
          .leftJoin(
            "public.assessment_result as result",
            "result.assessment_id",
            "snapshot.assessment_id",
          )
          .whereNull("result.assessment_id")
          .orderBy(["snapshot.deadline_at", "snapshot.assessment_id"])
          .first<
            Acceptance & {
              orders_last_hour: string;
              pipeline_version: string;
              policy_version: string;
              payload: ValidatedAssessment;
              policy_definition: unknown;
              traceparent: string | null;
            }
          >(
            "accepted.*",
            "snapshot.orders_last_hour",
            "snapshot.pipeline_version",
            "snapshot.policy_version",
            "snapshot.payload",
            "snapshot.traceparent",
            "snapshot.policy_definition",
          );
        if (!row || !(await lockAssessment(trx, row.assessment_id, false)))
          return false;
        const key = { ...identity, assessment_id: row.assessment_id };
        if (
          await trx("public.assessment_result")
            .where(key)
            .first("assessment_id")
        )
          return false;
        const parent = row.traceparent
          ? propagation.extract(ROOT_CONTEXT, { traceparent: row.traceparent })
          : ROOT_CONTEXT;
        return tracer.startActiveSpan(
          "assessment.evaluate",
          {
            attributes: {
              "assessment.id": row.assessment_id,
              "assessment.policy_version": row.policy_version,
            },
          },
          parent,
          async (span) => {
            try {
              const pinned = {
                policyVersion: row.policy_version,
                pipelineVersion: row.pipeline_version,
              };
              let outcome: Outcome;
              const withinDeadline = () =>
                trx("public.assessment_snapshot")
                  .where(key)
                  .whereRaw("deadline_at > clock_timestamp()")
                  .first("assessment_id");
              if (!(await withinDeadline())) {
                outcome = technicalError("DEADLINE_EXCEEDED", pinned);
              } else if (row.pipeline_version !== pipelineVersion) {
                outcome = technicalError("PIPELINE_UNAVAILABLE", pinned);
              } else {
                const signals = {
                  "features.ordersLastHour": Number(row.orders_last_hour),
                  "features.deviceScore": syntheticDeviceScore(
                    row.payload.context?.deviceRef,
                  ),
                };
                const evaluation = evaluate(
                  parsePolicy(row.policy_definition),
                  signals,
                );
                const evidence = { ...pinned, signals, ...evaluation };
                const { decision } = evaluation;
                outcome = decision
                  ? {
                      status:
                        decision === "REVIEW" ? "AWAITING_REVIEW" : "COMPLETED",
                      decision,
                      score: evaluation.score,
                      explanation: evidence,
                      reason_codes: [
                        decision === "REVIEW"
                          ? "MANUAL_REVIEW"
                          : decision === "DECLINE"
                            ? "RISK_DECLINED"
                            : "RISK_APPROVED",
                      ],
                    }
                  : technicalError("REQUIRED_SIGNAL_MISSING", evidence);
              }
              if (outcome.decision !== null && !(await withinDeadline())) {
                outcome = technicalError("DEADLINE_EXCEEDED", pinned);
              }
              await publishResult(trx, identity, correlation(row), outcome);
              span.setAttribute("assessment.status", outcome.status);
              return true;
            } finally {
              span.end();
            }
          },
        );
      });
    },
  };
}

export type AssessmentStore = ReturnType<typeof createAssessmentStore>;
