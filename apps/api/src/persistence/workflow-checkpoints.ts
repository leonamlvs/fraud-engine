import type { Knex } from "knex";
import { providerField, type ProviderAttempt } from "../assessments/providers";
import type {
  NodeCheckpoint,
  WorkflowCheckpoints,
} from "../assessments/workflow";
import { assessmentLimits, executionQuery } from "./assessment-work";
import {
  withIntegrationTransaction,
  type IntegrationScope,
  type IntegrationScopeColumns,
} from "./integration-scope";

const checkpointTable = "public.assessment_workflow_checkpoint";
export const providerAttemptTable = "public.assessment_provider_attempt";

export function providerAttemptRow(
  identity: IntegrationScopeColumns,
  assessmentId: string,
  attempt: number,
  provider: ProviderAttempt,
) {
  return {
    ...identity,
    assessment_id: assessmentId,
    attempt,
    provider: provider.provider,
    provider_version: provider.version,
    status: provider.status,
    score: provider.value,
    elapsed_ms: provider.elapsedMs,
    retry_after_ms: provider.retryAfterMs,
    circuit_open: provider.circuitRetryAfterMs !== undefined,
    cost_units: Number(provider.circuitRetryAfterMs === undefined),
  };
}

type ProviderRow = Pick<
  ReturnType<typeof providerAttemptRow>,
  | "provider"
  | "provider_version"
  | "status"
  | "score"
  | "elapsed_ms"
  | "retry_after_ms"
>;

export function assessmentCheckpoints(
  db: Knex,
  scope: IntegrationScope,
  assessmentId: string,
  fence: string,
  attempt: number,
): WorkflowCheckpoints {
  function guarded<T>(
    work: (
      trx: Knex.Transaction,
      identity: IntegrationScopeColumns,
    ) => Promise<T>,
  ) {
    return withIntegrationTransaction(db, scope, async (trx, identity) => {
      const claimed = executionQuery(trx, assessmentId).where({
        state: "RUNNING",
        fence,
        attempts: attempt,
      });
      if (!(await claimed.clone().forUpdate().first("assessment_id")))
        throw new Error("Workflow checkpoint fence was lost");
      const current = await claimed
        .whereRaw("lease_until > clock_timestamp()")
        .whereExists(
          trx("public.assessment_snapshot")
            .select(trx.raw("1"))
            .where("assessment_id", assessmentId)
            .whereRaw(
              "deadline_at > clock_timestamp() + ? * interval '1 millisecond'",
              [assessmentLimits.persistenceMs],
            ),
        )
        .first("assessment_id");
      if (!current) throw new Error("Workflow checkpoint deadline was reached");
      return work(trx, identity);
    });
  }

  return {
    load: () =>
      guarded(async (trx) => {
        const nodes = await trx(checkpointTable)
          .where({ assessment_id: assessmentId, reusable: true })
          .where("attempt", "<", attempt)
          .distinctOn("node_id")
          .orderBy("node_id")
          .orderBy("attempt", "desc")
          .select<(NodeCheckpoint & { node_id: string })[]>(
            "node_id",
            "ancestors",
            "output",
            "reusable",
          );
        const receipts = await trx(providerAttemptTable)
          .where({ assessment_id: assessmentId })
          .where("attempt", "<", attempt)
          .whereIn("status", ["OK", "MISSING", "INVALID"])
          .distinctOn("provider")
          .orderBy("provider")
          .orderBy("attempt", "desc")
          .select<ProviderRow[]>(
            "provider",
            "provider_version",
            "status",
            "score",
            "elapsed_ms",
            "retry_after_ms",
          );
        return {
          nodes: new Map(
            nodes.map(({ node_id, ...checkpoint }) => [node_id, checkpoint]),
          ),
          providers: new Map(
            receipts.map((row) => {
              const field = providerField(row.provider);
              return [
                field,
                {
                  provider: row.provider,
                  field,
                  version: row.provider_version,
                  status: row.status,
                  value: row.score,
                  elapsedMs: row.elapsed_ms,
                  retryAfterMs: row.retry_after_ms,
                },
              ];
            }),
          ),
        };
      }),
    saveNode: (id, checkpoint) =>
      guarded(async (trx, identity) => {
        await trx(checkpointTable).insert({
          ...identity,
          assessment_id: assessmentId,
          node_id: id,
          attempt,
          fence,
          ancestors: checkpoint.ancestors,
          output: checkpoint.output,
          reusable: checkpoint.reusable,
        });
      }),
    saveProvider: (provider) =>
      guarded(async (trx, identity) => {
        await trx(providerAttemptTable).insert(
          providerAttemptRow(identity, assessmentId, attempt, provider),
        );
      }),
  };
}
