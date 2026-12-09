import { randomUUID } from "node:crypto";
import {
  connect,
  type Channel,
  type ChannelModel,
  type ConfirmChannel,
  type Message,
} from "amqplib";
import {
  assessmentConsumer,
  InvalidAssessmentJob,
  type AssessmentCommand,
} from "../assessments/dispatch";
import { isIdentifier, isRecord } from "../assessments/input";
import {
  assessmentLimits,
  executeDestination,
  executeType,
} from "../persistence/assessment-work";
import type { Delivery } from "./assessment-outbox";

export const assessmentExchange = "fe.jobs.v1";
export const assessmentDlq = "fe.assessment.dead.v1";
const deadExchange = "fe.jobs.dead.v1";
const canonicalUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function rabbitEndpoint(value?: string) {
  if (!value || !URL.canParse(value))
    throw new Error("RABBITMQ_URL must be an AMQP URL");
  const url = new URL(value);
  if (url.protocol !== "amqp:" && url.protocol !== "amqps:")
    throw new Error("RABBITMQ_URL must be an AMQP URL");
  url.searchParams.set("heartbeat", "10");
  return url.toString();
}

export async function declareAssessmentQueues(channel: Channel) {
  await channel.assertExchange(assessmentExchange, "direct", { durable: true });
  await channel.assertExchange(deadExchange, "direct", { durable: true });
  await channel.assertQueue(assessmentDlq, {
    durable: true,
    arguments: { "x-queue-type": "quorum" },
  });
  await channel.bindQueue(assessmentDlq, deadExchange, assessmentDlq);
  await channel.assertQueue(assessmentConsumer, {
    durable: true,
    arguments: {
      "x-queue-type": "quorum",
      "x-delivery-limit": 3,
      "x-overflow": "reject-publish",
      "x-dead-letter-exchange": deadExchange,
      "x-dead-letter-routing-key": assessmentDlq,
      "x-dead-letter-strategy": "at-least-once",
      "x-delayed-retry-type": "failed",
      "x-delayed-retry-min": 250,
      "x-delayed-retry-max": 1000,
    },
  });
  await channel.bindQueue(
    assessmentConsumer,
    assessmentExchange,
    executeDestination,
  );
}

export function createConfirmedPublisher(channel: ConfirmChannel) {
  const pending = new Map<string, (error?: unknown) => void>();
  channel.on("return", (message: Message) => {
    const attempt = message.properties.headers?.["x-fe-publish-attempt"];
    if (typeof attempt === "string")
      pending.get(attempt)?.(
        new Error("RabbitMQ returned an unroutable assessment job"),
      );
  });
  channel.on("close", () => {
    for (const finish of pending.values())
      finish(new Error("Publisher channel closed"));
  });

  return function publish(delivery: Delivery) {
    return new Promise<void>((resolve, reject) => {
      const attempt = randomUUID();
      const finish = (error?: unknown) => {
        if (!pending.delete(attempt)) return;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(
        () => finish(new Error("Assessment publish timed out")),
        1000,
      );
      pending.set(attempt, finish);
      try {
        channel.publish(
          assessmentExchange,
          executeDestination,
          Buffer.from(JSON.stringify(delivery.envelope)),
          {
            persistent: true,
            mandatory: true,
            contentType: "application/json",
            messageId: delivery.envelope.messageId,
            correlationId: delivery.envelope.correlationId,
            headers: {
              "x-fe-publish-attempt": attempt,
              ...(delivery.envelope.traceparent
                ? { traceparent: delivery.envelope.traceparent }
                : {}),
            },
          },
          finish,
        );
      } catch (error) {
        finish(error);
      }
    });
  };
}

export function parseAssessmentJob(message: Message) {
  const { exchange, routingKey } = message.fields;
  const { messageId, correlationId, contentType } = message.properties;
  if (
    exchange !== assessmentExchange ||
    routingKey !== executeDestination ||
    !messageId ||
    !canonicalUuid.test(messageId) ||
    !isIdentifier(correlationId) ||
    contentType !== "application/json" ||
    message.content.length > 1024
  )
    throw new InvalidAssessmentJob();
  let body: unknown;
  try {
    body = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(message.content),
    );
  } catch {
    throw new InvalidAssessmentJob();
  }
  if (
    !isRecord(body) ||
    Object.keys(body).length !==
      10 +
        Number(Object.hasOwn(body, "traceparent")) +
        Number(Object.hasOwn(body, "causationId")) ||
    body.messageId !== messageId ||
    body.type !== executeType ||
    body.schemaVersion !== 1 ||
    body.producer !== "fraud-engine" ||
    body.correlationId !== correlationId ||
    body.aggregateVersion !== 1 ||
    typeof body.occurredAt !== "string" ||
    !Number.isFinite(Date.parse(body.occurredAt)) ||
    (Object.hasOwn(body, "traceparent") &&
      (typeof body.traceparent !== "string" ||
        body.traceparent.length > 128)) ||
    (Object.hasOwn(body, "causationId") &&
      (typeof body.causationId !== "string" ||
        !canonicalUuid.test(body.causationId))) ||
    typeof body.aggregateId !== "string" ||
    !canonicalUuid.test(body.aggregateId) ||
    typeof body.tenantId !== "string" ||
    !canonicalUuid.test(body.tenantId) ||
    !isRecord(body.payload) ||
    Object.keys(body.payload).length !== 4 ||
    body.payload.messageId !== messageId ||
    body.payload.assessmentId !== body.aggregateId ||
    body.payload.tenantId !== body.tenantId ||
    !isIdentifier(body.payload.integrationId)
  )
    throw new InvalidAssessmentJob();
  const job: AssessmentCommand = {
    messageId,
    assessmentId: body.aggregateId,
    tenantId: body.tenantId,
    integrationId: body.payload.integrationId,
  };
  return { job, correlationId };
}

export async function consumeAssessments(
  channel: Channel,
  handle: (job: AssessmentCommand, correlationId: string) => Promise<void>,
  onFailure: (reason: "invalid" | "retry" | "channel") => void,
) {
  const active = new Set<Promise<void>>();
  await channel.prefetch(assessmentLimits.runningGlobal);
  const { consumerTag } = await channel.consume(
    assessmentConsumer,
    (message) => {
      if (!message) {
        onFailure("channel");
        return;
      }
      const task = (async () => {
        try {
          const { job, correlationId } = parseAssessmentJob(message);
          await handle(job, correlationId);
        } catch (error) {
          const invalid = error instanceof InvalidAssessmentJob;
          onFailure(invalid ? "invalid" : "retry");
          channel.reject(message, !invalid);
          return;
        }
        channel.ack(message);
      })()
        .catch(() => onFailure("channel"))
        .finally(() => active.delete(task));
      active.add(task);
    },
    { noAck: false },
  );

  return async () => {
    try {
      await channel.cancel(consumerTag);
    } finally {
      await Promise.all(active);
    }
  };
}

export function createRabbitSession<T extends Channel, R>(
  endpoint: string,
  open: (connection: ChannelModel) => Promise<T>,
  setup: (channel: T) => Promise<R>,
) {
  let live: { connection: ChannelModel; value: R } | undefined;
  return {
    async get() {
      if (live) return live.value;
      const connection = await connect(endpoint, { timeout: 2500 });
      connection.on("error", () => undefined);
      connection.on("close", () => {
        if (live?.connection === connection) live = undefined;
      });
      try {
        const channel = await open(connection);
        channel.on("error", () => undefined);
        channel.once("close", () => {
          if (live?.connection === connection) live = undefined;
          void connection.close().catch(() => undefined);
        });
        const value = await setup(channel);
        live = { connection, value };
        return value;
      } catch (error) {
        await connection.close().catch(() => undefined);
        throw error;
      }
    },
    async close() {
      if (live) await live.connection.close().catch(() => undefined);
    },
  };
}
