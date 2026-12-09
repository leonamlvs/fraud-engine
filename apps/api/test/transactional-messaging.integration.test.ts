import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import knex, { type Knex } from "knex";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { acceptAssessment } from "../src/persistence/assessment-acceptance";
import { DemoGenerationUnavailable } from "../src/persistence/demo-session";
import {
  type IntegrationScope,
  type IntegrationScopeColumns,
  withIntegrationTransaction,
} from "../src/persistence/integration-scope";
import {
  enqueueAssessmentMessage,
  InboxMessageConflict,
  processInbox,
} from "../src/persistence/transactional-messaging";

const tenantA = randomUUID();
const tenantB = randomUUID();
const standalone = { tenantId: tenantA, integrationId: "commerce", demo: null };
const probeTable = "messaging_probe_" + randomUUID().replaceAll("-", "");
let admin: Knex;
let runtime: Knex;
let probeCreated = false;

beforeAll(async () => {
  const owner = new URL(process.env.MIGRATION_DATABASE_URL ?? "");
  const app = new URL(process.env.TENANT_TEST_DATABASE_URL ?? "");
  assert(["postgres:", "postgresql:"].includes(owner.protocol));
  assert(["postgres:", "postgresql:"].includes(app.protocol));
  assert(["127.0.0.1", "localhost", "[::1]"].includes(app.hostname));
  assert(owner.host === app.host && owner.pathname === app.pathname);
  assert(
    app.username === "fraud_engine_app" && owner.username !== app.username,
  );
  admin = knex({ client: "pg", connection: owner.href });
  runtime = knex({ client: "pg", connection: app.href });
  await admin("public.tenant").insert([
    { id: tenantA, name: "Messaging tenant A" },
    { id: tenantB, name: "Messaging tenant B" },
  ]);
  await admin.schema.withSchema("public").createTable(probeTable, (table) => {
    table.uuid("message_id").notNullable();
    table.uuid("tenant_id").notNullable();
    table.uuid("session_id").notNullable();
    table.bigInteger("generation").notNullable();
    table.text("integration_id").notNullable();
  });
  probeCreated = true;
  await admin.raw("GRANT INSERT ON public.?? TO fraud_engine_app", [
    probeTable,
  ]);
});

afterAll(async () => {
  try {
    if (admin) {
      if (probeCreated)
        await admin.schema.withSchema("public").dropTable(probeTable);
      for (const table of [
        "outbox_delivery",
        "outbox",
        "inbox",
        "idempotency_record",
        "assessment_acceptance",
        "demo_session_local",
      ]) {
        await admin(table)
          .withSchema("public")
          .whereIn("tenant_id", [tenantA, tenantB])
          .delete();
      }
      await admin("public.tenant").whereIn("id", [tenantA, tenantB]).delete();
    }
  } finally {
    await Promise.all([admin?.destroy(), runtime?.destroy()]);
  }
});

function request(
  scope: IntegrationScope = standalone,
): Parameters<typeof acceptAssessment>[1] {
  return {
    ...scope,
    idempotencyKey: randomUUID(),
    expiresAt: new Date("2099-01-01T00:00:00Z"),
    payload: {
      schemaVersion: 1,
      requestId: randomUUID(),
      externalOrderId: randomUUID(),
      orderVersion: 1,
      currency: "BRL",
      totalMinor: 1200,
      customerRef: "synthetic-customer",
      payments: [{ paymentId: "part-a", method: "PIX", amountMinor: 1200 }],
    },
  };
}

function inboxMessage(scope: IntegrationScope = standalone) {
  return {
    scope,
    consumerId: "assessment-worker",
    messageId: randomUUID(),
    canonicalHash: createHash("sha256")
      .update("validated command")
      .digest("hex"),
  };
}

function outboxMessage(messageId: string, assessmentId: string) {
  return {
    messageId,
    assessmentId,
    type: "assessment.received",
    schemaVersion: 1,
    aggregateVersion: 1,
    correlationId: assessmentId,
    payload: { assessmentId },
    destinations: ["assessment-processing", "assessment-audit"] as const,
  };
}

function writeEffect(messageId: string) {
  return vi.fn(
    async (transaction: Knex.Transaction, scope: IntegrationScopeColumns) => {
      await transaction(probeTable)
        .withSchema("public")
        .insert({
          ...scope,
          message_id: messageId,
        });
    },
  );
}

async function demoSession() {
  const sessionId = randomUUID();
  await admin("public.demo_session_local").insert({
    tenant_id: tenantA,
    session_id: sessionId,
    current_generation: 1,
    state: "READY",
    seed_version: "test-v1",
    expires_at: admin.raw("clock_timestamp() + interval '5 minutes'"),
  });
  return { sessionId, generation: 1 };
}

test("the outbox commits with the receipt and keeps one message across equivalent keys", async () => {
  const input = request();
  const messageId = randomUUID();
  const write = vi.fn<Parameters<typeof acceptAssessment>[2]>(
    async (transaction, receipt, scope) => {
      await enqueueAssessmentMessage(
        transaction,
        scope,
        outboxMessage(messageId, receipt.assessmentId),
      );
      expect(
        await admin("public.outbox").where("message_id", messageId),
      ).toEqual([]);
    },
  );
  const receipt = await acceptAssessment(runtime, input, write);
  await expect(
    acceptAssessment(
      runtime,
      { ...input, idempotencyKey: randomUUID() },
      write,
    ),
  ).resolves.toEqual(receipt);
  expect(write).toHaveBeenCalledOnce();
  expect(
    await admin("public.outbox").where("assessment_id", receipt.assessmentId),
  ).toMatchObject([
    {
      message_id: messageId,
      tenant_id: tenantA,
      integration_id: input.integrationId,
      generation: "0",
      payload: { assessmentId: receipt.assessmentId },
    },
  ]);
  expect(
    await admin("public.outbox_delivery")
      .where("message_id", messageId)
      .orderBy("destination"),
  ).toMatchObject([
    {
      destination: "assessment-audit",
      status: "PENDING",
      attempts: 0,
      confirmed_at: null,
    },
    {
      destination: "assessment-processing",
      status: "PENDING",
      attempts: 0,
      confirmed_at: null,
    },
  ]);
  await withIntegrationTransaction(
    runtime,
    { ...input, integrationId: "other-client" },
    async (trx) => {
      expect(await trx("public.outbox").where("message_id", messageId)).toEqual(
        [],
      );
      expect(
        await trx("public.outbox_delivery").where("message_id", messageId),
      ).toEqual([]);
    },
  );
  expect(await runtime("public.outbox").where("message_id", messageId)).toEqual(
    [],
  );
});

test("a failure after enqueue rolls back both the message and the acceptance", async () => {
  const demo = await demoSession();
  const input = request({ ...standalone, demo });
  const messageId = randomUUID();
  const failure = new Error("failure after writing outbox");
  await expect(
    acceptAssessment(runtime, input, async (transaction, receipt, scope) => {
      await enqueueAssessmentMessage(
        transaction,
        scope,
        outboxMessage(messageId, receipt.assessmentId),
      );
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(
    await admin("public.assessment_acceptance").where(
      "external_order_id",
      input.payload.externalOrderId,
    ),
  ).toEqual([]);
  expect(
    await admin("public.idempotency_record").where("key", input.idempotencyKey),
  ).toEqual([]);
  expect(await admin("public.outbox").where("message_id", messageId)).toEqual(
    [],
  );
  expect(
    await admin("public.outbox_delivery").where("message_id", messageId),
  ).toEqual([]);
});

test("the outbox cannot reference an assessment in another integration", async () => {
  const foreign = await acceptAssessment(
    runtime,
    request({ ...standalone, integrationId: "other-client" }),
    async () => {},
  );
  const messageId = randomUUID();
  const input = request();
  await expect(
    acceptAssessment(runtime, input, (transaction, _receipt, scope) =>
      enqueueAssessmentMessage(
        transaction,
        scope,
        outboxMessage(messageId, foreign.assessmentId),
      ),
    ),
  ).rejects.toMatchObject({ code: "23503" });
  expect(await admin("public.outbox").where("message_id", messageId)).toEqual(
    [],
  );
  expect(
    await admin("public.idempotency_record").where("key", input.idempotencyKey),
  ).toEqual([]);
});

test("concurrent and late redeliveries deduplicate an effect and reject changed content", async () => {
  const input = inboxMessage();
  const work = writeEffect(input.messageId);
  const outcomes = await Promise.all(
    Array.from({ length: 10 }, () => processInbox(runtime, input, work)),
  );
  expect(outcomes.filter((outcome) => outcome === "processed")).toHaveLength(1);
  await expect(processInbox(runtime, input, work)).resolves.toBe("duplicate");
  await expect(
    processInbox(runtime, { ...input, canonicalHash: "b".repeat(64) }, work),
  ).rejects.toBeInstanceOf(InboxMessageConflict);
  expect(work).toHaveBeenCalledOnce();
  expect(
    await admin(probeTable).where("message_id", input.messageId),
  ).toHaveLength(1);
  expect(
    await admin("public.inbox").where("message_id", input.messageId),
  ).toMatchObject([
    { canonical_hash: input.canonicalHash, consumer_id: input.consumerId },
  ]);
});

test("a failed consumer rolls back the inbox claim and effect so a retry can apply both", async () => {
  const input = inboxMessage();
  const work = writeEffect(input.messageId);
  const failure = new Error("failure before committing inbox");
  await expect(
    processInbox(runtime, input, async (trx, scope) => {
      await work(trx, scope);
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(
    await admin("public.inbox").where("message_id", input.messageId),
  ).toEqual([]);
  expect(await admin(probeTable).where("message_id", input.messageId)).toEqual(
    [],
  );
  await expect(processInbox(runtime, input, work)).resolves.toBe("processed");
  expect(
    await admin("public.inbox").where("message_id", input.messageId),
  ).toHaveLength(1);
  expect(
    await admin(probeTable).where("message_id", input.messageId),
  ).toHaveLength(1);
});

test("logical consumers and integration scopes stay independent and stale generations are fenced", async () => {
  const demo = await demoSession();
  const otherDemo = await demoSession();
  const input = inboxMessage({ ...standalone, demo });
  const work = writeEffect(input.messageId);
  const scopedMessages = [
    input,
    { ...input, consumerId: "audit" },
    { ...input, scope: { ...standalone, demo: otherDemo } },
    { ...input, scope: standalone },
    { ...input, scope: { ...standalone, tenantId: tenantB } },
    { ...input, scope: { ...standalone, integrationId: "other-client" } },
  ];
  for (const message of scopedMessages) {
    await expect(processInbox(runtime, message, work)).resolves.toBe(
      "processed",
    );
  }
  await admin("public.demo_session_local")
    .where({ tenant_id: tenantA, session_id: demo.sessionId })
    .update({ current_generation: 2 });
  await expect(processInbox(runtime, input, work)).rejects.toBeInstanceOf(
    DemoGenerationUnavailable,
  );
  expect(work).toHaveBeenCalledTimes(6);

  const current = {
    ...input,
    scope: { ...standalone, demo: { ...demo, generation: 2 } },
  };
  await expect(
    processInbox(runtime, current, async (trx, scope) => {
      expect(
        await trx("public.inbox")
          .where("message_id", input.messageId)
          .pluck("generation"),
      ).toEqual(["2"]);
      await work(trx, scope);
    }),
  ).resolves.toBe("processed");
  expect(
    await admin("public.inbox").where("message_id", input.messageId),
  ).toHaveLength(7);
  await expect(
    runtime("public.inbox").where("message_id", input.messageId),
  ).resolves.toEqual([]);
  expect(
    await admin(probeTable).where({
      message_id: input.messageId,
      generation: 2,
    }),
  ).toHaveLength(1);
});
