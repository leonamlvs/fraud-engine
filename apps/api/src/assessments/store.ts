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
import {
  admitAssessment,
  auditDestination,
  executionQuery,
  settleExecution,
  type Execution,
} from "../persistence/assessment-work";
import { callbackDestination } from "../messaging/callback";
import { enqueueAssessmentMessage } from "../persistence/transactional-messaging";
import {
  cancelReview,
  lockAssessmentDecision,
  openReview,
} from "../reviews/persistence";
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
export type Acceptance = {
  assessment_id: string;
  request_id: string;
  external_order_id: string;
  order_version: string;
  tenant_id: string;
  session_id: string;
  generation: string;
};
export type Outcome = {
  status: "AWAITING_REVIEW" | "COMPLETED" | "ERROR" | "CANCELLED";
  decision: "APPROVE" | "REVIEW" | "DECLINE" | null;
  score: number | null;
  reason_codes: string[];
  explanation: Record<string, unknown>;
};

export function correlation(row: Acceptance): Correlation {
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

export async function publishResult(
  trx: Knex.Transaction,
  scope: IntegrationScopeColumns,
  details: Correlation,
  outcome: Outcome,
  traceparent = traceHeader(),
  decidedAt?: string,
  decisionVersion = 1,
) {
  const key = { ...scope, assessment_id: details.assessmentId };
  const result = {
    decision_version: decisionVersion,
    decided_at: decidedAt ?? trx.raw("clock_timestamp()"),
    ...outcome,
  };
  const table = trx("public.assessment_result");
  const [saved] =
    decisionVersion === 1
      ? await table
          .insert({ ...key, ...result })
          .returning<{ decided_at: Date }[]>("decided_at")
      : await table
          .where({
            ...key,
            decision_version: decisionVersion - 1,
            status: "AWAITING_REVIEW",
          })
          .update(result)
          .returning<{ decided_at: Date }[]>("decided_at");
  if (!saved) throw new Error("Decision persistence failed");
  if (outcome.status === "AWAITING_REVIEW" && outcome.score !== null)
    await openReview(
      trx,
      scope,
      details.assessmentId,
      outcome.score,
      outcome.explanation,
    );
  const eventId = randomUUID();
  await enqueueAssessmentMessage(trx, scope, {
    messageId: eventId,
    assessmentId: details.assessmentId,
    type: "risk.decision.v1",
    schemaVersion: 1,
    aggregateVersion: decisionVersion + 1,
    correlationId: details.requestId,
    traceparent,
    destinations: [callbackDestination],
    payload: {
      schemaVersion: 1,
      eventId,
      type: "risk.decision.v1",
      ...details,
      status: outcome.status,
      decision: outcome.decision,
      decisionVersion,
      reasonCodes: outcome.reason_codes,
      occurredAt: saved.decided_at.toISOString(),
    },
  });
}

export function technicalError(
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
          if (!(await admitAssessment(trx, identity.tenant_id)))
            throw new AssessmentProblem(429, "ASSESSMENT_CAPACITY_EXCEEDED");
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
          await trx("public.assessment_execution").insert({
            ...identity,
            assessment_id,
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
            destinations: [auditDestination],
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
          await lockAssessmentDecision(trx, acceptance.assessmentId);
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
          .leftJoin(
            "public.assessment_execution as execution",
            "execution.assessment_id",
            "accepted.assessment_id",
          )
          .where(filter)
          .first<
            Acceptance & {
              status: Outcome["status"] | null;
              execution_state: Exclude<Execution["state"], "FINISHED"> | null;
              decision: Outcome["decision"];
              decision_version: number | null;
              reason_codes: string[] | null;
            }
          >(
            "accepted.*",
            "result.status",
            "execution.state as execution_state",
            "result.decision",
            "result.decision_version",
            "result.reason_codes",
          );
        if (!row) return undefined;
        return {
          ...correlation(row),
          status: row.status ?? row.execution_state ?? "RECEIVED",
          decision: row.decision,
          decisionVersion: row.decision_version,
          reasonCodes: row.reason_codes ?? [],
        };
      });
    },
    cancel(scope: IntegrationScope, id: string) {
      return withIntegrationTransaction(db, scope, async (trx, identity) => {
        const key = { ...identity, assessment_id: id };
        const acceptance = await trx<Acceptance>("public.assessment_acceptance")
          .where(key)
          .first();
        if (!acceptance) return false;
        await lockAssessmentDecision(trx, id);
        const work = await executionQuery(trx, id).forUpdate().first();
        const current = await trx("public.assessment_result")
          .where(key)
          .first<{ status: Outcome["status"]; decision_version: number }>(
            "status",
            "decision_version",
          );
        if (current && current.status !== "AWAITING_REVIEW") return true;
        await publishResult(
          trx,
          identity,
          correlation(acceptance),
          {
            status: "CANCELLED",
            decision: null,
            score: null,
            reason_codes: ["ASSESSMENT_CANCELLED"],
            explanation: { error: "ASSESSMENT_CANCELLED" },
          },
          undefined,
          undefined,
          (current?.decision_version ?? 0) + 1,
        );
        if (current?.status === "AWAITING_REVIEW")
          await cancelReview(trx, identity, id);
        if (work && work.state !== "FINISHED")
          await settleExecution(trx, identity.tenant_id, work);
        return true;
      });
    },
    runNext(scope: IntegrationScope) {
      return withIntegrationTransaction(db, scope, async (trx, identity) => {
        const next = await trx<Execution>(
          "public.assessment_execution as execution",
        )
          .join(
            "public.assessment_snapshot as snapshot",
            "snapshot.assessment_id",
            "execution.assessment_id",
          )
          .where("execution.state", "RECEIVED")
          .whereRaw("execution.available_at <= clock_timestamp()")
          .orderBy(["snapshot.deadline_at", "execution.assessment_id"])
          .forUpdate("execution")
          .skipLocked()
          .first<Execution>("execution.*");
        if (!next) return false;
        const snapshot = await loadSnapshot(trx, next.assessment_id);
        const outcome =
          (await remainingBudget(trx, next.assessment_id)) > 0
            ? evaluateSnapshot(snapshot)
            : technicalError("DEADLINE_EXCEEDED", policyEvidence(snapshot));
        await persistExecution(trx, identity, next, snapshot, outcome);
        return true;
      });
    },
  };
}

export type AssessmentStore = ReturnType<typeof createAssessmentStore>;

export type Snapshot = Acceptance & {
  orders_last_hour: string;
  pipeline_version: string;
  policy_version: string;
  payload: ValidatedAssessment;
  policy_definition: unknown;
  traceparent: string | null;
};

export async function loadSnapshot(
  trx: Knex.Transaction,
  assessmentId: string,
) {
  const snapshot = await trx("public.assessment_snapshot as snapshot")
    .join(
      "public.assessment_acceptance as accepted",
      "accepted.assessment_id",
      "snapshot.assessment_id",
    )
    .where("snapshot.assessment_id", assessmentId)
    .first<Snapshot>(
      "accepted.*",
      "snapshot.orders_last_hour",
      "snapshot.pipeline_version",
      "snapshot.policy_version",
      "snapshot.payload",
      "snapshot.traceparent",
      "snapshot.policy_definition",
    );
  if (!snapshot) throw new Error("Assessment snapshot disappeared");
  return snapshot;
}

function policyEvidence(snapshot: Snapshot) {
  return {
    policyVersion: snapshot.policy_version,
    pipelineVersion: snapshot.pipeline_version,
  };
}

export function evaluateSnapshot(snapshot: Snapshot): Outcome {
  const tracer = trace.getTracer("fraud-engine.assessments");
  const parent = snapshot.traceparent
    ? propagation.extract(ROOT_CONTEXT, { traceparent: snapshot.traceparent })
    : ROOT_CONTEXT;
  return tracer.startActiveSpan(
    "assessment.evaluate",
    {
      attributes: {
        "assessment.id": snapshot.assessment_id,
        "assessment.policy_version": snapshot.policy_version,
      },
    },
    parent,
    (span) => {
      try {
        const policy = policyEvidence(snapshot);
        if (snapshot.pipeline_version !== pipelineVersion)
          return technicalError("PIPELINE_UNAVAILABLE", policy);
        const signals = {
          "features.ordersLastHour": Number(snapshot.orders_last_hour),
          "features.deviceScore": syntheticDeviceScore(
            snapshot.payload.context?.deviceRef,
          ),
        };
        const evaluation = evaluate(
          parsePolicy(snapshot.policy_definition),
          signals,
        );
        const evidence = { ...policy, signals, ...evaluation };
        const { decision } = evaluation;
        const outcome: Outcome = decision
          ? {
              status: decision === "REVIEW" ? "AWAITING_REVIEW" : "COMPLETED",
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
        span.setAttribute("assessment.status", outcome.status);
        return outcome;
      } finally {
        span.end();
      }
    },
  );
}

export async function remainingBudget(
  trx: Knex.Transaction,
  assessmentId: string,
) {
  const row = await trx("public.assessment_snapshot")
    .where("assessment_id", assessmentId)
    .first<{ remaining: number }>(
      trx.raw(
        "extract(epoch FROM (deadline_at - clock_timestamp()))::float8 * 1000 AS remaining",
      ),
    );
  if (!row) throw new Error("Assessment deadline disappeared");
  return row.remaining;
}

export async function persistExecution(
  trx: Knex.Transaction,
  identity: IntegrationScopeColumns,
  execution: Execution,
  snapshot: Snapshot,
  outcome: Outcome,
  recoverExpiredLease = false,
) {
  // Use the same PostgreSQL timestamp for the deadline check and the persisted result.
  const {
    rows: [cutoff],
  } = await trx.raw<{
    rows: [{ at: string; expired: boolean; lease_valid: boolean }];
  }>(
    `
    WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS at)
    SELECT moment.at::text, s.deadline_at <= moment.at AS expired,
      e.lease_until IS NULL OR e.lease_until > moment.at AS lease_valid
    FROM moment, public.assessment_snapshot s
    JOIN public.assessment_execution e USING (tenant_id, session_id, generation, integration_id, assessment_id)
    WHERE s.assessment_id = ?
  `,
    [execution.assessment_id],
  );
  if (!cutoff.expired && !cutoff.lease_valid && !recoverExpiredLease)
    return false;
  if (cutoff.expired)
    outcome = technicalError("DEADLINE_EXCEEDED", policyEvidence(snapshot));
  await publishResult(
    trx,
    identity,
    correlation(snapshot),
    outcome,
    snapshot.traceparent ?? undefined,
    cutoff.at,
  );
  await settleExecution(trx, identity.tenant_id, execution);
  return true;
}
