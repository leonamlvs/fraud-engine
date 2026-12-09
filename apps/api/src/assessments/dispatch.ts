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
  evaluateSnapshot,
  loadSnapshot,
  persistExecution,
  remainingBudget,
  technicalError,
  type Outcome,
  type Snapshot,
} from "./store";

export const assessmentConsumer = "fe.assessment.worker.v1";
export type AssessmentCommand = {
  messageId: string;
  assessmentId: string;
  tenantId: string;
  integrationId: string;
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
    demo: null,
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

export function createDispatch(db: Knex) {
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

  async function reserve(scope: IntegrationScope) {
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
      if (!next) return false;
      const load = trx("public.assessment_tenant_load").where(
        "tenant_id",
        identity.tenant_id,
      );
      const tenant = await load
        .clone()
        .forUpdate()
        .first<{ running: number }>("running");
      if (!tenant || tenant.running >= assessmentLimits.runningPerTenant)
        return false;
      const slot = await trx("public.assessment_worker_slot")
        .whereNull("fence")
        .orderBy("position")
        .forUpdate()
        .skipLocked()
        .first<{ position: number }>("position");
      if (!slot) return false;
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
      return true;
    });
  }

  let lastTenant: string | undefined;
  const lastIntegration = new Map<string, string>();
  return {
    async tick(reserveJobs = true) {
      await db.transaction(async (trx) => {
        // The outer transaction holds only the scheduler singleton lock.
        const {
          rows: [lock],
        } = await trx.raw<{ rows: [{ obtained: boolean }] }>(
          "SELECT pg_try_advisory_xact_lock(hashtextextended('assessment-dispatch-v1', 0)) AS obtained",
        );
        if (!lock.obtained) return;
        const scopes = await pendingScopes(trx);
        for (const scope of scopes) {
          for (
            let count = 0;
            count < assessmentLimits.pendingPerTenant;
            count++
          ) {
            if (!(await recoverOne(scope))) break;
          }
        }
        if (!reserveJobs) return;
        const tenants = new Map<string, IntegrationScope[]>();
        for (const scope of scopes) {
          const current = tenants.get(scope.tenantId) ?? [];
          current.push(scope);
          tenants.set(scope.tenantId, current);
        }
        for (const previous of lastIntegration.keys()) {
          if (!tenants.has(previous)) lastIntegration.delete(previous);
        }
        for (const tenant of rotate([...tenants.keys()], lastTenant)) {
          for (const scope of rotate(
            tenants.get(tenant) ?? [],
            lastIntegration.get(tenant),
            (item) => item.integrationId,
          )) {
            if (await reserve(scope)) {
              lastTenant = tenant;
              lastIntegration.set(tenant, scope.integrationId);
              break;
            }
          }
        }
      });
    },
  };
}

function rotate<T>(items: T[], last?: string, key = (item: T) => String(item)) {
  const index = items.findIndex(
    (item) => last !== undefined && key(item) > last,
  );
  return index > 0 ? [...items.slice(index), ...items.slice(0, index)] : items;
}

type Evaluator = (
  snapshot: Snapshot,
  signal: AbortSignal,
) => Outcome | Promise<Outcome>;

async function evaluateWithin(
  evaluator: Evaluator,
  snapshot: Snapshot,
  budget: number,
) {
  const signal = AbortSignal.timeout(budget);
  return Promise.race([
    Promise.resolve().then(() => evaluator(snapshot, signal)),
    new Promise<never>((_, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new RetryableAssessmentError()),
        { once: true },
      );
    }),
  ]);
}

export function createAssessmentHandler(
  db: Knex,
  evaluator: Evaluator = evaluateSnapshot,
) {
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
      return { budget, snapshot };
    });
    if (!started) return;

    let outcome: Outcome;
    let delay: number | undefined;
    try {
      const budget = Math.floor(started.budget - (performance.now() - start));
      if (budget <= 0) throw new RetryableAssessmentError();
      outcome = await evaluateWithin(evaluator, started.snapshot, budget);
    } catch (error) {
      if (error instanceof RetryableAssessmentError) delay = error.retryAfterMs;
      outcome = technicalError(
        delay === undefined ? "EVALUATION_FAILED" : "ATTEMPTS_EXHAUSTED",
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
