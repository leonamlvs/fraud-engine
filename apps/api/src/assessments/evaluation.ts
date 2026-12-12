import { propagation, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { evaluate, parsePolicy } from "./policy";
import { pipelineVersion, syntheticDeviceScore } from "./policy-v1";
import { providerPipelineVersion } from "./policy-v2";
import {
  enrich,
  type ProviderAttempt,
  type ProviderContext,
} from "./providers";
import {
  policyEvidence,
  technicalError,
  type Outcome,
  type Snapshot,
} from "./store";

export type Evaluation = {
  outcome: Outcome;
  providers: ProviderAttempt[];
  retryAfterMs?: number;
};

export async function evaluateSnapshot(
  snapshot: Snapshot,
  context: ProviderContext,
): Promise<Evaluation> {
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
    async (span) => {
      try {
        const metadata = policyEvidence(snapshot);
        const legacy = snapshot.pipeline_version === pipelineVersion;
        if (!legacy && snapshot.pipeline_version !== providerPipelineVersion)
          return {
            outcome: technicalError("PIPELINE_UNAVAILABLE", metadata),
            providers: [],
          };
        const policy = parsePolicy(snapshot.policy_definition);
        const enrichment = legacy
          ? { attempts: [], complete: true }
          : await enrich(
              snapshot.payload,
              snapshot.provider_concurrency,
              context,
            );
        const providers = enrichment.attempts;
        const signals = {
          "features.ordersLastHour": Number(snapshot.orders_last_hour),
          ...(legacy
            ? {
                "features.deviceScore": syntheticDeviceScore(
                  snapshot.payload.context?.deviceRef,
                ),
              }
            : Object.fromEntries(
                providers.map(({ field, value }) => [field, value]),
              )),
        };
        const evaluation = evaluate(policy, signals);
        const evidence = { ...metadata, signals, ...evaluation };
        if (!enrichment.complete) {
          span.setAttribute("assessment.status", "ERROR");
          return {
            outcome: technicalError("PROVIDER_BUDGET_EXHAUSTED", evidence),
            providers,
          };
        }

        const { decision, missing } = evaluation;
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
        const failures = providers.filter(({ field }) =>
          missing.includes(field),
        );
        const retry =
          failures.length > 0 &&
          failures.every(
            ({ status }) =>
              status === "RATE_LIMITED" ||
              status === "TIMEOUT" ||
              status === "UNAVAILABLE",
          );
        return {
          outcome,
          providers,
          ...(retry
            ? {
                retryAfterMs: Math.max(
                  ...failures.map(
                    (failure) =>
                      failure.retryAfterMs ?? failure.circuitRetryAfterMs ?? 0,
                  ),
                ),
              }
            : {}),
        };
      } finally {
        span.end();
      }
    },
  );
}
