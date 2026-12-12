import { createHash, randomUUID } from "node:crypto";
import type { Knex } from "knex";
import {
  assessmentLimits,
  executeDestination,
  executeType,
  executionQuery,
  settleExecution,
  type Execution,
} from "../persistence/assessment-work";
import {
  type IntegrationScope,
  withIntegrationTransaction,
} from "../persistence/integration-scope";
import {
  enqueueAssessmentMessage,
  processInbox,
} from "../persistence/transactional-messaging";
import {
  loadSnapshot,
  persistExecution,
  policyEvidence,
  remainingBudget,
  technicalError,
  type Outcome,
  type Snapshot,
} from "./store";
import {
  evaluateSnapshot,
  type Evaluation,
  type EvaluationContext,
} from "./evaluation";
import type { ProviderAttempt, ProviderContext } from "./providers";
import { createProviderCircuit } from "./provider-circuit";
import { DemoGenerationUnavailable } from "../persistence/demo-session";
import {
  assessmentCheckpoints,
  providerAttemptRow,
  providerAttemptTable,
} from "../persistence/workflow-checkpoints";
import { workflowPipelineVersion } from "./workflow-definition";

export const assessmentConsumer = "fe.assessment.worker.v1";
export type AssessmentCommand = {
  messageId: string;
  assessmentId: string;
  tenantId: string;
  integrationId: string;
  demo?: NonNullable<IntegrationScope["demo"]>;
};

export class InvalidAssessmentJob extends Error {}
export class RetryableAssessmentError extends Error {
  constructor(readonly retryAfterMs = 0) {
    super("Temporary assessment evaluation failure");
  }
}

export function commandScope(job: AssessmentCommand): IntegrationScope {
  return {
    tenantId: job.tenantId,
    integrationId: job.integrationId,
    demo: job.demo ?? null,
  };
}

export async function pendingScopes(db: Knex): Promise<IntegrationScope[]> {
  const { rows } = await db.raw<{
    rows: { tenant_id: string; integration_id: string }[];
  }>("SELECT * FROM public.pending_assessment_scopes()");
  return rows.map((row) => ({
    tenantId: row.tenant_id,
    integrationId: row.integration_id,
    demo: null,
  }));
}

function retryDelay(attempt: number, retryAfterMs = 0) {
  return Math.max(250 * 2 ** (attempt - 1), retryAfterMs);
}

function canRetry(attempt: number, remaining: number, delay: number) {
  return (
    attempt < assessmentLimits.attempts &&
    remaining >
      delay + assessmentLimits.evaluationMs + assessmentLimits.persistenceMs
  );
}

function executionWithDeadline(trx: Knex.Transaction) {
  return trx("public.assessment_execution as execution")
    .join(
      "public.assessment_snapshot as snapshot",
      "snapshot.assessment_id",
      "execution.assessment_id",
    )
    .orderBy(["snapshot.deadline_at", "execution.assessment_id"])
    .forUpdate("execution")
    .skipLocked();
}

type ReservedAssessment = {
  command: AssessmentCommand;
  correlationId: string;
};

export function createDispatch(db: Knex, coordinated = false) {
  async function recoverOne(scope: IntegrationScope) {
    return withIntegrationTransaction(db, scope, async (trx, identity) => {
      const row = await executionWithDeadline(trx)
        .whereNot("execution.state", "FINISHED")
        .andWhere((query) =>
          query
            .whereRaw("snapshot.deadline_at <= clock_timestamp()")
            .orWhereRaw("execution.lease_until <= clock_timestamp()"),
        )
        .first<Execution>("execution.*");
      if (!row) return false;
      const remaining = await remainingBudget(trx, row.assessment_id);
      const delay = retryDelay(row.attempts);
      if (
        remaining > 0 &&
        row.fence &&
        canRetry(row.attempts, remaining, delay)
      ) {
        await settleExecution(trx, identity.tenant_id, row, {
          delayMs: delay,
          expired: true,
        });
      } else {
        const snapshot = await loadSnapshot(trx, row.assessment_id);
        await persistExecution(
          trx,
          identity,
          row,
          snapshot,
          technicalError(
            remaining <= 0 ? "DEADLINE_EXCEEDED" : "ATTEMPTS_EXHAUSTED",
          ),
          true,
        );
      }
      return true;
    });
  }

  async function reserve(
    scope: IntegrationScope,
  ): Promise<ReservedAssessment | undefined> {
    return withIntegrationTransaction(db, scope, async (trx, identity) => {
      const next = await executionWithDeadline(trx)
        .where("execution.state", "RECEIVED")
        .where("execution.attempts", "<", assessmentLimits.attempts)
        .whereRaw("execution.available_at <= clock_timestamp()")
        .whereRaw(
          "snapshot.deadline_at > clock_timestamp() + ? * interval '1 millisecond'",
          [assessmentLimits.persistenceMs],
        )
        .first<Execution>("execution.*");
      if (!next) return;
      const load = trx("public.assessment_tenant_load").where(
        "tenant_id",
        identity.tenant_id,
      );
      const tenant = await load
        .clone()
        .forUpdate()
        .first<{ running: number }>("running");
      if (!tenant || tenant.running >= assessmentLimits.runningPerTenant)
        return;
      const slot = await trx("public.assessment_worker_slot")
        .whereNull("fence")
        .orderBy("position")
        .forUpdate()
        .skipLocked()
        .first<{ position: number }>("position");
      if (!slot) return;
      const snapshot = await loadSnapshot(trx, next.assessment_id);
      const intake = await trx("public.outbox")
        .where({
          assessment_id: next.assessment_id,
          type: "assessment.received",
        })
        .first<{ message_id: string }>("message_id");
      const messageId = randomUUID();
      const command: AssessmentCommand = {
        messageId,
        assessmentId: next.assessment_id,
        tenantId: identity.tenant_id,
        integrationId: identity.integration_id,
        ...(scope.demo ? { demo: scope.demo } : {}),
      };
      await load.increment("running");
      await trx("public.assessment_worker_slot")
        .where("position", slot.position)
        .update({ fence: messageId });
      await executionQuery(trx, next.assessment_id).update({
        state: "QUEUED",
        attempts: next.attempts + 1,
        fence: messageId,
        slot: slot.position,
        lease_until: trx.raw(
          "clock_timestamp() + ? * interval '1 millisecond'",
          [assessmentLimits.leaseMs],
        ),
      });
      await enqueueAssessmentMessage(trx, identity, {
        messageId,
        assessmentId: next.assessment_id,
        type: executeType,
        schemaVersion: 1,
        aggregateVersion: 1,
        correlationId: snapshot.request_id,
        causationId: intake?.message_id,
        traceparent: snapshot.traceparent ?? undefined,
        payload: command,
        destinations: [executeDestination],
      });
      return { command, correlationId: snapshot.request_id };
    });
  }

  let lastTenant: string | undefined;
  const lastIntegration = new Map<string, string>();
  return {
    reserve,
    recoverOne,
    tick(reserveJobs = true) {
      return db.transaction(async (trx) => {
        // The outer transaction holds only the scheduler singleton lock.
        const {
          rows: [lock],
        } = await trx.raw<{ rows: [{ obtained: boolean }] }>(
          "SELECT pg_try_advisory_xact_lock(hashtextextended('assessment-dispatch-v1', 0)) AS obtained",
        );
        if (!lock.obtained) return [];
        const scopes = await pendingScopes(trx);
        if (coordinated) {
          const { rows } = await trx.raw<{
            rows: {
              tenant_id: string;
              integration_id: string;
              session_id: string;
              generation: string;
            }[];
          }>("SELECT * FROM public.pending_coordinated_demo_scopes()");
          scopes.push(
            ...rows.map((row) => ({
              tenantId: row.tenant_id,
              integrationId: row.integration_id,
              demo: {
                sessionId: row.session_id,
                generation: Number(row.generation),
              },
            })),
          );
        }
        for (const scope of scopes) {
          for (
            let count = 0;
            count < assessmentLimits.pendingPerTenant;
            count++
          ) {
            if (
              !(await recoverOne(scope).catch((error: unknown) =>
                fencedDemo(error, scope),
              ))
            )
              break;
          }
        }
        if (!reserveJobs) return [];
        const tenants = new Map<string, IntegrationScope[]>();
        for (const scope of scopes) {
          const current = tenants.get(scope.tenantId) ?? [];
          current.push(scope);
          tenants.set(scope.tenantId, current);
        }
        for (const previous of lastIntegration.keys()) {
          if (!tenants.has(previous)) lastIntegration.delete(previous);
        }
        const queued: ReservedAssessment[] = [];
        for (const tenant of rotate([...tenants.keys()], lastTenant)) {
          for (const scope of rotate(
            tenants.get(tenant) ?? [],
            lastIntegration.get(tenant),
            dispatchKey,
          )) {
            const reserved = await reserve(scope).catch((error: unknown) =>
              fencedDemo(error, scope),
            );
            if (reserved) {
              queued.push(reserved);
              lastTenant = tenant;
              lastIntegration.set(tenant, dispatchKey(scope));
              break;
            }
          }
        }
        return queued;
      });
    },
  };
}

function fencedDemo(error: unknown, scope: IntegrationScope) {
  if (!scope.demo || !(error instanceof DemoGenerationUnavailable)) throw error;
}

function dispatchKey(scope: IntegrationScope) {
  return (
    scope.integrationId + (scope.demo ? "\u001f" + scope.demo.sessionId : "")
  );
}

function rotate<T>(items: T[], last?: string, key = (item: T) => String(item)) {
  const index = items.findIndex(
    (item) => last !== undefined && key(item) > last,
  );
  return index > 0 ? [...items.slice(index), ...items.slice(0, index)] : items;
}

type Evaluator = (
  snapshot: Snapshot,
  context: EvaluationContext,
) => Evaluation | Promise<Evaluation>;

async function evaluateWithin(
  evaluator: Evaluator,
  snapshot: Snapshot,
  budget: number,
  attempt: number,
  canStart: ProviderContext["canStart"],
  providerPermit: ProviderContext["providerPermit"],
  checkpoints: EvaluationContext["checkpoints"],
) {
  const signal = AbortSignal.timeout(budget);
  const context = {
    signal,
    expiresAt: performance.now() + budget,
    attempt,
    canStart,
    providerPermit,
    checkpoints,
  };
  const result = await Promise.race([
    Promise.resolve().then(() => evaluator(snapshot, context)),
    new Promise<never>((_, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new RetryableAssessmentError()),
        { once: true },
      );
    }),
  ]);
  if (performance.now() >= context.expiresAt)
    throw new RetryableAssessmentError();
  return result;
}

export function createAssessmentHandler(
  db: Knex,
  evaluator: Evaluator = evaluateSnapshot,
) {
  const permit = createProviderCircuit();
  return async (job: AssessmentCommand, correlationId: string) => {
    const start = performance.now();
    const scope = commandScope(job);
    const started = await withIntegrationTransaction(db, scope, async (trx) => {
      const source = await trx("public.outbox as message")
        .join(
          "public.outbox_delivery as delivery",
          "delivery.message_id",
          "message.message_id",
        )
        .where({
          "message.message_id": job.messageId,
          "message.assessment_id": job.assessmentId,
          "message.type": executeType,
          "message.schema_version": 1,
          "message.correlation_id": correlationId,
          "delivery.destination": executeDestination,
        })
        .whereRaw("message.payload = ?::jsonb", [JSON.stringify(job)])
        .first("message.message_id");
      if (!source) throw new InvalidAssessmentJob();
      const row = await executionQuery(trx, job.assessmentId)
        .where({ state: "QUEUED", fence: job.messageId })
        .whereRaw("lease_until > clock_timestamp()")
        .forUpdate()
        .first();
      if (!row) return;
      const snapshot = await loadSnapshot(trx, job.assessmentId);
      const lease = await executionQuery(trx, job.assessmentId).first<{
        remaining: number;
      }>(
        trx.raw(
          "extract(epoch FROM (lease_until - clock_timestamp()))::float8 * 1000 AS remaining",
        ),
      );
      const sharedBudget = Math.min(
        lease?.remaining ?? 0,
        await remainingBudget(trx, job.assessmentId),
      );
      const budget = Math.min(
        assessmentLimits.evaluationMs,
        Math.floor(sharedBudget) - assessmentLimits.persistenceMs,
      );
      if (budget <= 0) return;
      await executionQuery(trx, job.assessmentId).update({ state: "RUNNING" });
      return { budget, snapshot, attempt: row.attempts };
    });
    if (!started) return;
    const workflow =
      started.snapshot.pipeline_version === workflowPipelineVersion;

    let outcome: Outcome;
    let delay: number | undefined;
    let providers: ProviderAttempt[] = [];
    // The check commits before any adapter runs. The final write checks the same fence again.
    const canStart = () =>
      withIntegrationTransaction(db, scope, async (trx) => {
        const current = await executionQuery(trx, job.assessmentId)
          .where({ state: "RUNNING", fence: job.messageId })
          .whereRaw("lease_until > clock_timestamp()")
          .whereExists(
            trx("public.assessment_snapshot")
              .select(trx.raw("1"))
              .where("assessment_id", job.assessmentId)
              .whereRaw(
                "deadline_at > clock_timestamp() + ? * interval '1 millisecond'",
                [assessmentLimits.persistenceMs],
              ),
          )
          .first("assessment_id");
        return !!current;
      });
    try {
      const budget = Math.floor(started.budget - (performance.now() - start));
      if (budget <= 0) throw new RetryableAssessmentError();
      const evaluated = await evaluateWithin(
        evaluator,
        started.snapshot,
        budget,
        started.attempt,
        canStart,
        (provider) =>
          permit(
            [
              started.snapshot.tenant_id,
              scope.integrationId,
              started.snapshot.session_id,
              started.snapshot.generation,
            ],
            provider,
          ),
        workflow
          ? assessmentCheckpoints(
              db,
              scope,
              job.assessmentId,
              job.messageId,
              started.attempt,
            )
          : undefined,
      );
      outcome = evaluated.outcome;
      providers = evaluated.providers;
      delay = evaluated.retryAfterMs;
    } catch (error) {
      if (error instanceof RetryableAssessmentError) delay = error.retryAfterMs;
      outcome = technicalError(
        delay === undefined ? "EVALUATION_FAILED" : "ATTEMPTS_EXHAUSTED",
        policyEvidence(started.snapshot),
      );
    }

    const canonicalHash = createHash("sha256")
      .update(
        JSON.stringify([
          job.messageId,
          job.assessmentId,
          job.tenantId,
          job.integrationId,
          correlationId,
          ...(job.demo ? [job.demo.sessionId, job.demo.generation] : []),
        ]),
      )
      .digest("hex");
    await processInbox(
      db,
      {
        scope,
        consumerId: assessmentConsumer,
        messageId: job.messageId,
        canonicalHash,
      },
      async (trx, identity) => {
        const row = await executionQuery(trx, job.assessmentId)
          .forUpdate()
          .first();
        if (!row || row.state !== "RUNNING" || row.fence !== job.messageId)
          return;
        // Receiving a validated command also proves broker delivery, even if the relay lost its confirmation.
        await trx("public.outbox_delivery")
          .where({
            message_id: job.messageId,
            destination: executeDestination,
            status: "PENDING",
          })
          .update({
            status: "CONFIRMED",
            confirmed_at: trx.fn.now(),
            relay_token: null,
          });
        if (!workflow && providers.length) {
          await trx(providerAttemptTable).insert(
            providers.map((provider) =>
              providerAttemptRow(
                identity,
                job.assessmentId,
                row.attempts,
                provider,
              ),
            ),
          );
        }
        if (delay !== undefined) {
          const backoff = retryDelay(row.attempts, delay);
          const remaining = await remainingBudget(trx, job.assessmentId);
          const valid = await executionQuery(trx, job.assessmentId)
            .whereRaw("lease_until > clock_timestamp()")
            .first("assessment_id");
          if (valid && canRetry(row.attempts, remaining, backoff)) {
            await settleExecution(trx, identity.tenant_id, row, {
              delayMs: backoff,
              expired: false,
            });
            return;
          }
        }
        await persistExecution(trx, identity, row, started.snapshot, outcome);
      },
    );
  };
}
