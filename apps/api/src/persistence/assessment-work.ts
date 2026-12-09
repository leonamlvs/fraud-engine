import type { Knex } from "knex";

export const assessmentLimits = {
  pendingPerTenant: 32,
  runningPerTenant: 2,
  runningGlobal: 4,
  attempts: 3,
  leaseMs: 3000,
  evaluationMs: 750,
  persistenceMs: 250,
} as const;

export const executeDestination = "fe.assessment.execute.v1";
export const executeType = "assessment.execute.v1";
export const auditDestination = "fe.assessment.audit.v1";

export type Execution = {
  assessment_id: string;
  state: "RECEIVED" | "QUEUED" | "RUNNING" | "FINISHED";
  attempts: number;
  fence: string | null;
  slot: number | null;
  lease_until: Date | null;
  available_at: Date;
  last_lease_expired_at: Date | null;
};

export async function admitAssessment(trx: Knex.Transaction, tenantId: string) {
  const tenant = { tenant_id: tenantId };
  await trx("public.assessment_tenant_load")
    .insert(tenant)
    .onConflict("tenant_id")
    .ignore();
  const reserved = await trx("public.assessment_tenant_load")
    .where(tenant)
    .where("pending", "<", assessmentLimits.pendingPerTenant)
    .increment("pending");
  return reserved === 1;
}

export function executionQuery(trx: Knex.Transaction, assessmentId: string) {
  return trx<Execution>("public.assessment_execution").where(
    "assessment_id",
    assessmentId,
  );
}

export async function settleExecution(
  trx: Knex.Transaction,
  tenantId: string,
  execution: Execution,
  retry?: { delayMs: number; expired: boolean },
) {
  const updated = await executionQuery(trx, execution.assessment_id).update({
    state: retry ? "RECEIVED" : "FINISHED",
    fence: null,
    slot: null,
    lease_until: null,
    ...(retry
      ? {
          available_at: trx.raw(
            "clock_timestamp() + ? * interval '1 millisecond'",
            [retry.delayMs],
          ),
          ...(retry.expired ? { last_lease_expired_at: trx.fn.now() } : {}),
        }
      : {}),
  });
  if (updated !== 1) throw new Error("Assessment execution state disappeared");
  const tenant = trx("public.assessment_tenant_load").where(
    "tenant_id",
    tenantId,
  );
  if (!retry || execution.fence) {
    const changed = await tenant.update({
      pending: trx.raw(retry ? "pending" : "pending - 1"),
      running: trx.raw(execution.fence ? "running - 1" : "running"),
    });
    if (changed !== 1)
      throw new Error("Assessment tenant capacity disappeared");
  }
  if (execution.fence) {
    const released = await trx("public.assessment_worker_slot")
      .where({ position: execution.slot, fence: execution.fence })
      .update({ fence: null });
    if (released !== 1) throw new Error("Assessment worker slot was replaced");
    await trx("public.outbox_delivery")
      .where({
        message_id: execution.fence,
        destination: executeDestination,
        status: "PENDING",
      })
      .update({ status: "ABANDONED", relay_token: null });
  }
}
