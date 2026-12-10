import { createHash } from "node:crypto";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const standalone = "00000000-0000-0000-0000-000000000000";
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}Z$/;
const traceId = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const eventTopics: readonly string[] = ["fe.assessments.v1"];

export type KafkaEvent = Readonly<{
  messageId: string;
  producer: string;
  type: string;
  schemaVersion: 1;
  occurredAt: string;
  correlationId: string;
  aggregateId: string;
  aggregateVersion: number;
  streamId: string;
  streamSequence: number;
  scope: {
    sessionId: string;
    generation: number;
    tenantId: string;
    integrationId: string;
  };
  causationId?: string;
  traceparent?: string;
  demoSessionId?: string;
  demoGenerationId?: number;
  tenantId: string;
  payload: Record<string, unknown>;
}>;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function integer(value: unknown, min: number): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= min
  );
}

function hasKeys(value: object, keys: string[]) {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function validPayload(
  event: Record<string, unknown>,
  body: Record<string, unknown>,
) {
  if (body.assessmentId !== event.aggregateId) return false;
  if (event.type === "assessment.received")
    return (
      event.aggregateVersion === 1 &&
      hasKeys(body, [
        "assessmentId",
        "requestId",
        "externalOrderId",
        "orderVersion",
        "tenantId",
        "demoSessionId",
        "demoGenerationId",
      ]) &&
      body.requestId === event.correlationId &&
      matches(body.externalOrderId, identifier) &&
      integer(body.orderVersion, 1) &&
      body.tenantId === event.tenantId &&
      body.demoSessionId === (event.demoSessionId ?? null) &&
      body.demoGenerationId === (event.demoGenerationId ?? null)
    );
  if (
    !hasKeys(body, ["assessmentId", "status", "decision", "decisionVersion"]) ||
    !integer(body.decisionVersion, 1) ||
    event.aggregateVersion !== body.decisionVersion + 1
  )
    return false;
  if (event.type === "risk.review_requested")
    return body.status === "AWAITING_REVIEW" && body.decision === "REVIEW";
  return (
    event.type === "risk.decided" &&
    (body.status === "COMPLETED"
      ? body.decision === "APPROVE" || body.decision === "DECLINE"
      : (body.status === "CANCELLED" || body.status === "ERROR") &&
        body.decision === null)
  );
}

export function parseKafkaEvent(
  value: unknown,
  topic: string,
): KafkaEvent | undefined {
  if (
    !object(value) ||
    !Object.keys(value).every((key) =>
      [
        "messageId",
        "producer",
        "type",
        "schemaVersion",
        "occurredAt",
        "correlationId",
        "aggregateId",
        "aggregateVersion",
        "streamId",
        "streamSequence",
        "scope",
        "payload",
        "causationId",
        "traceparent",
        "demoSessionId",
        "demoGenerationId",
        "tenantId",
      ].includes(key),
    ) ||
    value.producer !== "fraud-engine" ||
    typeof value.streamId !== "string" ||
    !eventTopics.includes(topic) ||
    value.streamId + ".v1" !== topic ||
    value.schemaVersion !== 1 ||
    typeof value.type !== "string" ||
    !matches(value.messageId, uuid) ||
    !matches(value.aggregateId, uuid) ||
    !matches(value.correlationId, identifier) ||
    !matches(value.occurredAt, utc) ||
    Number.isNaN(Date.parse(value.occurredAt)) ||
    !integer(value.aggregateVersion, 1) ||
    !integer(value.streamSequence, 1) ||
    (value.causationId !== undefined && !matches(value.causationId, uuid)) ||
    (value.traceparent !== undefined && !matches(value.traceparent, traceId)) ||
    !object(value.scope) ||
    !hasKeys(value.scope, [
      "sessionId",
      "generation",
      "tenantId",
      "integrationId",
    ]) ||
    !matches(value.scope.sessionId, uuid) ||
    !integer(value.scope.generation, 0) ||
    (value.scope.generation === 0
      ? value.scope.sessionId !== standalone ||
        value.demoSessionId !== undefined ||
        value.demoGenerationId !== undefined
      : value.scope.sessionId === standalone ||
        value.demoSessionId !== value.scope.sessionId ||
        value.demoGenerationId !== value.scope.generation) ||
    !matches(value.tenantId, uuid) ||
    value.scope.tenantId !== value.tenantId ||
    !matches(value.scope.integrationId, identifier) ||
    !object(value.payload) ||
    !validPayload(value, value.payload)
  )
    return;
  return value as KafkaEvent;
}

export function streamKey(event: KafkaEvent) {
  const { sessionId, generation, tenantId, integrationId } = event.scope;
  return JSON.stringify([
    event.producer,
    tenantId,
    integrationId,
    sessionId,
    generation,
    event.streamId,
    event.aggregateId,
  ]);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!object(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

export function eventHash(event: KafkaEvent) {
  return createHash("sha256")
    .update(JSON.stringify(canonical(event)))
    .digest("hex");
}
