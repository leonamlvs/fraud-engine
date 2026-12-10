import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { Kafka, logLevel, type Consumer, type Producer } from "kafkajs";
import { eventTopics, parseKafkaEvent, streamKey } from "./kafka-event";
import { createKafkaInbox } from "./kafka-inbox";

export function kafkaClient(brokers: string[], clientId: string, ssl = false) {
  return new Kafka({
    brokers,
    clientId,
    ssl,
    connectionTimeout: 3000,
    requestTimeout: 5000,
    retry: { retries: 2 },
    logLevel: logLevel.NOTHING,
  });
}

type Delivery = { topic: string; attempt: number; envelope: unknown };

export function createKafkaRelay(
  db: Knex,
  producer: Pick<Producer, "send">,
  report: (code: string) => void,
) {
  async function settle(
    id: string,
    topic: string,
    lease: string,
    published: boolean,
  ) {
    const { rows } = await db.raw<{ rows: { settled: boolean }[] }>(
      "SELECT public.settle_kafka_delivery(?, ?, ?, ?) AS settled",
      [id, topic, lease, published],
    );
    return rows[0]?.settled === true;
  }

  return async () => {
    const lease = randomUUID();
    const { rows } = await db.raw<{ rows: Delivery[] }>(
      "SELECT * FROM public.claim_kafka_delivery(?)",
      [lease],
    );
    await Promise.all(
      rows.map(async ({ topic, envelope, attempt }) => {
        const event = parseKafkaEvent(envelope, topic);
        if (!event) {
          report("KAFKA_OUTBOX_EVENT_INVALID");
          return;
        }
        try {
          await producer.send({
            topic,
            acks: -1,
            timeout: 5000,
            messages: [{ key: streamKey(event), value: JSON.stringify(event) }],
          });
        } catch {
          if (await settle(event.messageId, topic, lease, false))
            report(
              attempt === 8 ? "KAFKA_STREAM_BLOCKED" : "KAFKA_PUBLISH_DEFERRED",
            );
          return;
        }
        if (!(await settle(event.messageId, topic, lease, true)))
          report("KAFKA_RELAY_LEASE_LOST");
      }),
    );
    return rows.length;
  };
}

export async function runKafkaConsumer(
  db: Knex,
  consumer: Consumer,
  group: string,
  report: (code: string) => void,
) {
  const persist = createKafkaInbox(db, group);
  await consumer.subscribe({ topics: [...eventTopics], fromBeginning: true });
  await consumer.run({
    autoCommit: false,
    eachMessage: async ({ topic, partition, message, pause }) => {
      const result = await persist(
        { topic, partition, offset: message.offset },
        message.key?.toString(),
        message.value?.toString(),
      );
      if (result === "blocked") {
        pause();
        report("KAFKA_PARTITION_BLOCKED");
        return;
      }
      await consumer.commitOffsets([
        { topic, partition, offset: (BigInt(message.offset) + 1n).toString() },
      ]);
    },
  });
}
