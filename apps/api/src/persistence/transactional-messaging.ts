import type { Knex } from "knex";
import {
  type IntegrationScope,
  type IntegrationScopeColumns,
  withIntegrationTransaction,
} from "./integration-scope";

type AssessmentMessage = Readonly<{
  messageId: string;
  assessmentId: string;
  type: string;
  schemaVersion: number;
  aggregateVersion: number;
  correlationId: string;
  causationId?: string;
  traceparent?: string;
  streamId?: string;
  payload: Readonly<Record<string, unknown>>;
  destinations: readonly [string, ...string[]];
}>;

/** Persist the message with the business change in the caller's integration transaction. */
export async function enqueueAssessmentMessage(
  transaction: Knex.Transaction,
  scope: IntegrationScopeColumns,
  message: AssessmentMessage,
): Promise<void> {
  if (!message.destinations.length) {
    throw new TypeError("An outbox message requires a destination");
  }
  await transaction("public.outbox").insert({
    ...scope,
    message_id: message.messageId,
    assessment_id: message.assessmentId,
    type: message.type,
    schema_version: message.schemaVersion,
    ...(message.streamId ? { stream_id: message.streamId } : {}),
    aggregate_version: message.aggregateVersion,
    correlation_id: message.correlationId,
    causation_id: message.causationId ?? null,
    traceparent: message.traceparent ?? null,
    payload: message.payload,
  });
  await transaction("public.outbox_delivery").insert(
    message.destinations.map((destination) => ({
      ...scope,
      message_id: message.messageId,
      destination,
    })),
  );
}

type InboxMessage = Readonly<{
  scope: IntegrationScope;
  consumerId: string;
  messageId: string;
  canonicalHash: string;
}>;

export class InboxMessageConflict extends Error {
  constructor() {
    super("Inbox message ID already used with different content");
    this.name = "InboxMessageConflict";
  }
}

/** Pass validated content and authorized scope. Acknowledge after this transaction resolves. */
export function processInbox(
  db: Knex,
  message: InboxMessage,
  work: (
    transaction: Knex.Transaction,
    scope: IntegrationScopeColumns,
  ) => Promise<void>,
): Promise<"processed" | "duplicate"> {
  return withIntegrationTransaction(
    db,
    message.scope,
    async (transaction, scope) => {
      const identity = {
        ...scope,
        consumer_id: message.consumerId,
        message_id: message.messageId,
      };
      const [claimed] = await transaction("public.inbox")
        .insert({ ...identity, canonical_hash: message.canonicalHash })
        .onConflict(Object.keys(identity))
        .ignore()
        .returning("message_id");
      if (claimed) {
        await work(transaction, scope);
        return "processed";
      }

      // In READ COMMITTED the lookup sees the row that won the concurrent insert.
      const existing = await transaction<{ canonical_hash: string }>(
        "public.inbox",
      )
        .where(identity)
        .first("canonical_hash");
      if (!existing)
        throw new Error("Inbox record disappeared during deduplication");
      if (existing.canonical_hash !== message.canonicalHash)
        throw new InboxMessageConflict();
      return "duplicate";
    },
  );
}
