import { propagation, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { evaluate, parsePolicy, type Policy, type Signal } from "./policy";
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
import { workflowPipelineVersion, type Workflow } from "./workflow-definition";
import {
  evaluateWorkflow,
  temporaryProviderFailure,
  type WorkflowCheckpoints,
} from "./workflow";

export type Evaluation = {
  outcome: Outcome;
  providers: ProviderAttempt[];
  retryAfterMs?: number;
};

export type EvaluationContext = ProviderContext & {
  checkpoints?: WorkflowCheckpoints;
};

function resultFor(
  evaluation: {
    decision: Outcome["decision"];
    score: Outcome["score"];
    missing: Signal[];
  },
  evidence: Outcome["explanation"],
  providers: ProviderAttempt[],
  error = "REQUIRED_SIGNAL_MISSING",
): Evaluation {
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
    : technicalError(error, evidence);
  const failures = providers.filter(({ field }) => missing.includes(field));
  return {
    outcome,
    providers,
    ...(failures.length && failures.every(temporaryProviderFailure)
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
}

async function evaluateGraph(
  snapshot: Snapshot,
  context: EvaluationContext,
  policy: Policy,
  workflow: Workflow,
) {
  const metadata = policyEvidence(snapshot);
  if (!context.checkpoints)
    return {
      outcome: technicalError("WORKFLOW_UNAVAILABLE", metadata),
      providers: [],
    };
  const { result, attempts } = await evaluateWorkflow(
    policy,
    workflow,
    { "features.ordersLastHour": Number(snapshot.orders_last_hour) },
    new Set(snapshot.payload.payments.map(({ method }) => method)),
    context.checkpoints,
    (fields, save) =>
      enrich(snapshot.payload, snapshot.provider_concurrency, context, {
        fields,
        save,
      }),
    context.signal,
  );
  return result
    ? resultFor(
        result,
        { ...metadata, ...result },
        attempts,
        result.error ?? undefined,
      )
    : {
        outcome: technicalError("PROVIDER_BUDGET_EXHAUSTED", metadata),
        providers: attempts,
        retryAfterMs: 0,
      };
}

export async function evaluateSnapshot(
  snapshot: Snapshot,
  context: EvaluationContext,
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
        const graph = snapshot.pipeline_version === workflowPipelineVersion;
        if (
          !legacy &&
          !graph &&
          snapshot.pipeline_version !== providerPipelineVersion
        )
          return {
            outcome: technicalError("PIPELINE_UNAVAILABLE", metadata),
            providers: [],
          };
        const policy = parsePolicy(snapshot.policy_definition);
        if (graph !== !!policy.workflow)
          return {
            outcome: technicalError("PIPELINE_UNAVAILABLE", metadata),
            providers: [],
          };
        if (policy.workflow) {
          const evaluation = await evaluateGraph(
            snapshot,
            context,
            policy,
            policy.workflow,
          );
          span.setAttribute("assessment.status", evaluation.outcome.status);
          return evaluation;
        }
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

        const result = resultFor(evaluation, evidence, providers);
        span.setAttribute("assessment.status", result.outcome.status);
        return result;
      } finally {
        span.end();
      }
    },
  );
}
