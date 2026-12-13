import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import knex, { type Knex } from "knex";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  acceptAssessment,
  AssessmentIdempotencyConflict,
} from "../src/persistence/assessment-acceptance";
import { DemoGenerationUnavailable } from "../src/persistence/demo-session";

type Request = Parameters<typeof acceptAssessment>[1];
type OnAccepted = Parameters<typeof acceptAssessment>[2];
const tenantA = randomUUID();
const tenantB = randomUUID();
const probe = "acceptance_probe_" + randomUUID().replaceAll("-", "");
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
    { id: tenantA, name: "Assessment tenant A" },
    { id: tenantB, name: "Assessment tenant B" },
  ]);
  await admin.schema.withSchema("public").createTable(probe, (table) => {
    table.uuid("assessment_id").notNullable();
    table.uuid("order_id").notNullable();
  });
  probeCreated = true;
  await admin.raw("GRANT INSERT ON public.?? TO fraud_engine_app", [probe]);
});

afterAll(async () => {
  try {
    if (admin) {
      if (probeCreated)
        await admin.schema.withSchema("public").dropTable(probe);
      const sessions = await admin("public.demo_session_local")
        .whereIn("tenant_id", [tenantA, tenantB])
        .pluck("session_id");
      await admin("public.demo_assessment_usage")
        .whereIn("session_id", sessions)
        .delete();
      for (const table of [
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

function request(): Request {
  return {
    tenantId: tenantA,
    integrationId: "commerce-integration",
    demo: null,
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
      payments: [
        {
          paymentId: "part-a",
          method: "CARD",
          amountMinor: 900,
          instrumentRef: "synthetic-card",
        },
        { paymentId: "part-b", method: "PIX", amountMinor: 300 },
      ],
      context: { deviceRef: "synthetic-device", regionCode: "BR-SP" },
    },
  };
}

function effect(input: Request) {
  return vi.fn<OnAccepted>(async (transaction, acceptance) => {
    await transaction(probe).withSchema("public").insert({
      assessment_id: acceptance.assessmentId,
      order_id: input.payload.externalOrderId,
    });
  });
}

function receipts(input: Request) {
  return admin("public.assessment_acceptance").where(
    "external_order_id",
    input.payload.externalOrderId,
  );
}

function effects(input: Request) {
  return admin(probe)
    .withSchema("public")
    .where("order_id", input.payload.externalOrderId);
}

async function session(tenantId: string, sessionId = randomUUID()) {
  await admin("public.demo_session_local").insert({
    tenant_id: tenantId,
    session_id: sessionId,
    current_generation: 1,
    state: "READY",
    seed_version: "test-v1",
    expires_at: admin.raw("clock_timestamp() + interval '5 minutes'"),
  });
  return { sessionId, generation: 1 };
}

test("demo assessment quotas are cumulative across tenants and charge only committed acceptances", async () => {
  const demo = await session(tenantA);
  await session(tenantB, demo.sessionId);
  const scope = { session_id: demo.sessionId };
  const load = (generation: number, count: number) =>
    admin.raw(
      `INSERT INTO public.assessment_acceptance
        (assessment_id, tenant_id, session_id, generation, integration_id,
         external_order_id, order_version, request_id, canonical_hash, expires_at)
       SELECT gen_random_uuid(), ?, ?, ?, 'commerce-integration',
         gen_random_uuid()::text, 1, gen_random_uuid()::text, repeat('a', 64),
         clock_timestamp() + interval '1 hour'
       FROM generate_series(1, ?::integer)`,
      [tenantA, demo.sessionId, generation, count],
    );

  await load(1, 299);
  const first = { ...request(), demo };
  const second = { ...request(), demo, tenantId: tenantB };
  const result = await Promise.allSettled([
    acceptAssessment(runtime, first, effect(first)),
    acceptAssessment(runtime, second, effect(second)),
  ]);
  const winner = result[0].status === "fulfilled" ? 0 : 1;
  const loser = winner === 0 ? 1 : 0;
  const receipt = result[winner];
  assert(receipt.status === "fulfilled");
  const accepted = winner === 0 ? first : second;
  const rejected = loser === 0 ? first : second;
  expect(result[loser]).toMatchObject({
    status: "rejected",
    reason: { code: "P0101" },
  });
  expect(await receipts(rejected)).toEqual([]);
  expect(await effects(rejected)).toEqual([]);
  expect(
    await admin("public.idempotency_record").where(
      "key",
      rejected.idempotencyKey,
    ),
  ).toEqual([]);
  const replay = { ...accepted, idempotencyKey: randomUUID() };
  await expect(
    acceptAssessment(runtime, replay, effect(replay)),
  ).resolves.toEqual(receipt.value);
  await expect(
    acceptAssessment(
      runtime,
      { ...accepted, payload: request().payload },
      effect(accepted),
    ),
  ).rejects.toBeInstanceOf(AssessmentIdempotencyConflict);

  for (const generation of [2, 3]) await load(generation, 300);
  await admin("public.demo_session_local")
    .where(scope)
    .update({ current_generation: 4 });
  const exhausted = {
    ...request(),
    demo: { ...demo, generation: 4 },
    tenantId: tenantB,
  };
  await expect(
    acceptAssessment(runtime, exhausted, effect(exhausted)),
  ).rejects.toMatchObject({ code: "P0102" });
  expect(await effects(exhausted)).toEqual([]);
  expect(
    await admin("public.demo_assessment_usage")
      .where(scope)
      .orderBy("generation")
      .pluck("accepted"),
  ).toEqual(["900", "300", "300", "300"]);
  await expect(
    runtime("public.demo_assessment_usage").select(),
  ).rejects.toMatchObject({ code: "42501" });
});

test("an equivalent second key is stored and replays the original receipt after response loss", async () => {
  const input = request();
  const work = effect(input);
  const original = await acceptAssessment(runtime, input, work);
  const { payments, context, ...otherFields } = input.payload;
  const alias = {
    ...input,
    idempotencyKey: randomUUID(),
    expiresAt: new Date(0),
    payload: {
      payments: [...payments].reverse(),
      context: {
        regionCode: context?.regionCode,
        deviceRef: context?.deviceRef,
      },
      ...otherFields,
    },
  };
  await expect(acceptAssessment(runtime, alias, work)).resolves.toEqual(
    original,
  );
  await expect(acceptAssessment(runtime, alias, work)).resolves.toEqual(
    original,
  );
  await expect(acceptAssessment(runtime, input, work)).resolves.toEqual(
    original,
  );
  expect(work).toHaveBeenCalledOnce();
  expect(await receipts(input)).toMatchObject([
    {
      assessment_id: original.assessmentId,
      expires_at: input.expiresAt,
      request_id: input.payload.requestId,
    },
  ]);
  expect(
    await admin("public.idempotency_record")
      .where("assessment_id", original.assessmentId)
      .orderBy("key")
      .pluck("key"),
  ).toEqual([input.idempotencyKey, alias.idempotencyKey].sort());
  expect(await effects(input).pluck("assessment_id")).toEqual([
    original.assessmentId,
  ]);

  for (const payload of [
    { ...input.payload, orderVersion: 2 },
    { ...input.payload, requestId: randomUUID() },
    { ...input.payload, context: undefined },
  ]) {
    await expect(
      acceptAssessment(
        runtime,
        { ...alias, expiresAt: input.expiresAt, payload },
        work,
      ),
    ).rejects.toBeInstanceOf(AssessmentIdempotencyConflict);
  }
  expect(await receipts(input)).toHaveLength(1);
  expect(work).toHaveBeenCalledOnce();
});

test("two concurrent keys for one version share the single initial effect", async () => {
  const input = request();
  const work = effect(input);
  const [first, second] = await Promise.all([
    acceptAssessment(runtime, input, work),
    acceptAssessment(runtime, { ...input, idempotencyKey: randomUUID() }, work),
  ]);
  expect(second).toEqual(first);
  expect(work).toHaveBeenCalledOnce();
  expect(await receipts(input)).toHaveLength(1);
  expect(await effects(input)).toHaveLength(1);
  expect(
    await admin("public.idempotency_record").where(
      "assessment_id",
      first.assessmentId,
    ),
  ).toHaveLength(2);
});

test("one key racing across two versions cannot overwrite its binding or leave a provisional receipt", async () => {
  const first = request();
  const second = {
    ...first,
    payload: { ...first.payload, orderVersion: 2, requestId: randomUUID() },
  };
  const work = effect(first);
  const outcomes = await Promise.allSettled([
    acceptAssessment(runtime, first, work),
    acceptAssessment(runtime, second, work),
  ]);
  expect(
    outcomes.filter((outcome) => outcome.status === "fulfilled"),
  ).toHaveLength(1);
  expect(
    outcomes.find((outcome) => outcome.status === "rejected"),
  ).toMatchObject({
    reason: expect.any(AssessmentIdempotencyConflict),
  });
  expect(work).toHaveBeenCalledOnce();
  const saved = await receipts(first);
  expect(saved).toHaveLength(1);
  expect(await effects(first).pluck("assessment_id")).toEqual([
    saved[0]?.assessment_id,
  ]);
  expect(
    await admin("public.idempotency_record")
      .where("key", first.idempotencyKey)
      .pluck("assessment_id"),
  ).toEqual([saved[0]?.assessment_id]);
});

test("a failed initial effect rolls back the key and the receipt", async () => {
  const input = request();
  const work = effect(input);
  const failure = new Error("failure after writing acceptance effect");
  await expect(
    acceptAssessment(runtime, input, async (transaction, receipt, scope) => {
      await work(transaction, receipt, scope);
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(await receipts(input)).toEqual([]);
  expect(await effects(input)).toEqual([]);
  expect(
    await admin("public.idempotency_record").where("key", input.idempotencyKey),
  ).toEqual([]);
  const retried = await acceptAssessment(runtime, input, work);
  expect(await effects(input).pluck("assessment_id")).toEqual([
    retried.assessmentId,
  ]);
});

test("the same key is independent across tenants, integrations, sessions and generations", async () => {
  const input = request();
  const demo = await session(tenantA);
  const unrelatedDemo = await session(tenantA);
  const work = effect(input);
  const original = await Promise.all([
    acceptAssessment(runtime, input, work),
    acceptAssessment(runtime, { ...input, tenantId: tenantB }, work),
    acceptAssessment(
      runtime,
      { ...input, integrationId: "another-client" },
      work,
    ),
    acceptAssessment(runtime, { ...input, demo }, work),
    acceptAssessment(runtime, { ...input, demo: unrelatedDemo }, work),
  ]);
  await admin("public.demo_session_local")
    .where({ tenant_id: tenantA, session_id: demo.sessionId })
    .update({ current_generation: 2 });

  await expect(
    acceptAssessment(runtime, { ...input, demo }, work),
  ).rejects.toBeInstanceOf(DemoGenerationUnavailable);
  const current = await acceptAssessment(
    runtime,
    { ...input, demo: { ...demo, generation: 2 } },
    async (transaction, receipt, scope) => {
      for (const table of [
        "public.assessment_acceptance",
        "public.idempotency_record",
      ]) {
        expect(await transaction(table).pluck("assessment_id")).toEqual([
          receipt.assessmentId,
        ]);
      }
      await work(transaction, receipt, scope);
    },
  );

  const expected = [...original, current].map(
    (receipt) => receipt.assessmentId,
  );
  expect(new Set(expected).size).toBe(6);
  expect(work).toHaveBeenCalledTimes(6);
  expect(await receipts(input).pluck("assessment_id")).toEqual(
    expect.arrayContaining(expected),
  );
  expect(await runtime("public.assessment_acceptance")).toEqual([]);
  expect(await runtime("public.idempotency_record")).toEqual([]);
});
