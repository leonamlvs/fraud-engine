import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { type AssessmentCommand, commandScope } from "../assessments/dispatch";
import {
  assessmentLimits,
  executeDestination,
  executeType,
} from "../persistence/assessment-work";
import {
  type IntegrationScope,
  withIntegrationTransaction,
} from "../persistence/integration-scope";

export type AssessmentEnvelope = {
  messageId: string;
  type: typeof executeType;
  schemaVersion: 1;
  occurredAt: string;
  producer: "fraud-engine";
  correlationId: string;
  causationId?: string;
  traceparent?: string;
  aggregateId: string;
  aggregateVersion: 1;
  tenantId: string;
  payload: AssessmentCommand;
};

export type Delivery = {
  envelope: AssessmentEnvelope;
  token: string;
  attempt: number;
};

export function createAssessmentOutbox(db: Knex) {
  function update(
    delivery: Delivery,
    work: (
      query: Knex.QueryBuilder,
      trx: Knex.Transaction,
    ) => PromiseLike<number>,
  ) {
    return withIntegrationTransaction(
      db,
      commandScope(delivery.envelope.payload),
      (trx) =>
        Promise.resolve(
          work(
            trx("public.outbox_delivery").where({
              message_id: delivery.envelope.messageId,
              destination: executeDestination,
              status: "PENDING",
              relay_token: delivery.token,
            }),
            trx,
          ),
        ),
    );
  }

  return {
    claim(scope: IntegrationScope) {
      return withIntegrationTransaction(db, scope, async (trx) => {
        const rows = await trx("public.outbox_delivery as delivery")
          .join(
            "public.outbox as message",
            "message.message_id",
            "delivery.message_id",
          )
          .join(
            "public.assessment_execution as execution",
            "execution.fence",
            "message.message_id",
          )
          .join(
            "public.assessment_snapshot as snapshot",
            "snapshot.assessment_id",
            "execution.assessment_id",
          )
          .where({
            "delivery.destination": executeDestination,
            "delivery.status": "PENDING",
            "message.type": executeType,
            "execution.state": "QUEUED",
          })
          .where("delivery.attempts", "<", assessmentLimits.attempts)
          .whereRaw("delivery.available_at <= clock_timestamp()")
          .whereRaw(
            "LEAST(execution.lease_until, snapshot.deadline_at) > clock_timestamp()",
          )
          .orderBy(["delivery.available_at", "delivery.message_id"])
          .limit(assessmentLimits.runningPerTenant)
          .forUpdate("delivery")
          .skipLocked()
          .select<
            {
              payload: AssessmentCommand;
              correlation_id: string;
              causation_id: string | null;
              traceparent: string | null;
              occurred_at: Date;
              attempts: number;
            }[]
          >(
            "message.payload",
            "message.correlation_id",
            "message.causation_id",
            "message.traceparent",
            "message.occurred_at",
            "delivery.attempts",
          );
        if (!rows.length) return [];
        const token = randomUUID();
        await trx("public.outbox_delivery")
          .where({ destination: executeDestination })
          .whereIn(
            "message_id",
            rows.map(({ payload }) => payload.messageId),
          )
          .update({
            relay_token: token,
            attempts: trx.raw("attempts + 1"),
            available_at: trx.raw(
              "clock_timestamp() + interval '1500 milliseconds'",
            ),
          });
        return rows.map((row): Delivery => ({
          envelope: {
            messageId: row.payload.messageId,
            type: executeType,
            schemaVersion: 1,
            occurredAt: row.occurred_at.toISOString(),
            producer: "fraud-engine",
            correlationId: row.correlation_id,
            ...(row.causation_id ? { causationId: row.causation_id } : {}),
            ...(row.traceparent ? { traceparent: row.traceparent } : {}),
            aggregateId: row.payload.assessmentId,
            aggregateVersion: 1,
            tenantId: row.payload.tenantId,
            payload: row.payload,
          },
          token,
          attempt: row.attempts + 1,
        }));
      });
    },
    confirm(delivery: Delivery) {
      return update(delivery, (query, trx) =>
        query.update({
          status: "CONFIRMED",
          confirmed_at: trx.fn.now(),
          relay_token: null,
        }),
      );
    },
    defer(delivery: Delivery) {
      return update(delivery, (query, trx) =>
        query.update({
          relay_token: null,
          available_at: trx.raw(
            "clock_timestamp() + ? * interval '1 millisecond'",
            [200 * 2 ** (delivery.attempt - 1)],
          ),
        }),
      );
    },
  };
}
