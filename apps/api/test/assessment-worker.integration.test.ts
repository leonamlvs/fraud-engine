import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import assert from "node:assert/strict";
import { connect, type Channel, type ChannelModel } from "amqplib";
import knex from "knex";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  assessmentConsumer,
  createAssessmentHandler,
  createDispatch,
  RetryableAssessmentError,
} from "../src/assessments/dispatch";
import { demoTenants, initialPolicy } from "../src/assessments/policy-v1";
import { createAssessmentStore } from "../src/assessments/store";
import { evaluateSnapshot } from "../src/assessments/evaluation";
import { createAssessmentOutbox } from "../src/messaging/assessment-outbox";
import {
  assessmentDlq,
  assessmentExchange,
  consumeAssessments,
  createConfirmedPublisher,
  declareAssessmentQueues,
  parseAssessmentJob,
} from "../src/messaging/rabbitmq";
import {
  assessmentLimits,
  executeDestination,
  executeType,
} from "../src/persistence/assessment-work";
import type { ValidatedAssessment } from "../src/persistence/assessment-acceptance";
import {
  withIntegrationTransaction,
  type IntegrationScope,
} from "../src/persistence/integration-scope";
import { assessmentCheckpoints } from "../src/persistence/workflow-checkpoints";
import { createRuntime } from "../src/runtime";
import { workflowPolicy } from "./fixtures/policy-workflow";

function configured(name: string) {
  const value = process.env[name];
  if (!value)
    throw new Error(`Set ${name} or run the isolated worker smoke script`);
  return value;
}

const runtimeUrl = configured("ASSESSMENT_WORKER_DATABASE_URL");
const brokerUrl = configured("ASSESSMENT_WORKER_RABBITMQ_URL");
const admin = knex({
  client: "pg",
  connection: configured("ASSESSMENT_WORKER_ADMIN_URL"),
});
const db = knex({ client: "pg", connection: runtimeUrl });
const store = createAssessmentStore(db);
const outbox = createAssessmentOutbox(db);
const scopes = {
  a: { tenantId: demoTenants.a, integrationId: "worker-a", demo: null },
  other: { tenantId: demoTenants.a, integrationId: "worker-other", demo: null },
  b: { tenantId: demoTenants.b, integrationId: "worker-b", demo: null },
} satisfies Record<string, IntegrationScope>;
let broker: ChannelModel;
let channel: Channel;

beforeAll(async () => {
  broker = await connect(brokerUrl);
  channel = await broker.createChannel();
  await declareAssessmentQueues(channel);
});

afterAll(async () => {
  if (broker) await broker.close();
  await Promise.all([db.destroy(), admin.destroy()]);
});

function request(): ValidatedAssessment {
  return {
    schemaVersion: 1,
    requestId: randomUUID(),
    externalOrderId: randomUUID(),
    orderVersion: 1,
    currency: "BRL",
    totalMinor: 5000,
    customerRef: "synthetic-" + randomUUID(),
    payments: [
      {
        paymentId: randomUUID(),
        method: "CARD",
        amountMinor: 5000,
        instrumentRef: "synthetic-card-01",
      },
    ],
    context: { deviceRef: "synthetic-device-01" },
  };
}

async function accept(scope: IntegrationScope = scopes.a) {
  return (await store.create(scope, randomUUID(), request())).assessmentId;
}

async function view(scope: IntegrationScope, id: string) {
  return store.read(scope, { id });
}

function work(id: string) {
  return admin("assessment_execution").where("assessment_id", id).first();
}

function expire(ids: string[]) {
  return admin("assessment_snapshot")
    .whereIn("assessment_id", ids)
    .update({ deadline_at: admin.raw("clock_timestamp()") });
}

async function expectCounts(id: string, callbacks: number) {
  expect(
    await admin("assessment_result").where("assessment_id", id),
  ).toHaveLength(callbacks);
  expect(
    await admin("outbox").where({
      assessment_id: id,
      type: "risk.decision.v1",
    }),
  ).toHaveLength(callbacks);
}

async function take(queue: string) {
  return vi.waitFor(
    async () => {
      const message = await channel.get(queue);
      assert(message);
      return message;
    },
    { timeout: 5000, interval: 100 },
  );
}

test("relay confirms, then a process crash after the database commit redelivers one assessment effect", async () => {
  const id = await accept();
  await createDispatch(db).tick();
  const [delivery] = await outbox.claim(scopes.a);
  assert(delivery);
  const publishing = await broker.createConfirmChannel();
  await createConfirmedPublisher(publishing)(delivery);
  expect(await outbox.confirm(delivery)).toBe(1);
  await publishing.close();

  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    const { connect } = require("amqplib");
    const knex = require("knex");
    const { createAssessmentHandler, assessmentConsumer } = require("./apps/api/dist/assessments/dispatch.js");
    const { parseAssessmentJob } = require("./apps/api/dist/messaging/rabbitmq.js");
    (async () => {
      const db = knex({ client: "pg", connection: process.env.ASSESSMENT_WORKER_DATABASE_URL });
      const channel = await (await connect(process.env.ASSESSMENT_WORKER_RABBITMQ_URL)).createChannel();
      await channel.consume(assessmentConsumer, async (message) => {
        const { job, correlationId } = parseAssessmentJob(message);
        await createAssessmentHandler(db)(job, correlationId);
        process.kill(process.pid, "SIGKILL");
      });
    })().catch(() => process.exit(1));
  `,
    ],
    { stdio: "ignore", signal: AbortSignal.timeout(7000) },
  );
  expect(await once(child, "exit")).toEqual([null, "SIGKILL"]);

  const redelivery = await take(assessmentConsumer);
  expect(redelivery.fields.redelivered).toBe(true);
  expect(redelivery.properties.messageId).toBe(delivery.envelope.messageId);
  const { job, correlationId } = parseAssessmentJob(redelivery);
  const evaluator = vi.fn(evaluateSnapshot);
  await createAssessmentHandler(db, evaluator)(job, correlationId);
  channel.ack(redelivery);
  expect(evaluator).not.toHaveBeenCalled();
  expect(await view(scopes.a, id)).toMatchObject({
    status: "COMPLETED",
    decision: "APPROVE",
    decisionVersion: 1,
  });
  expect(await admin("inbox").where("message_id", job.messageId)).toHaveLength(
    1,
  );
  expect(
    await admin("outbox_delivery").where("message_id", job.messageId).first(),
  ).toMatchObject({ status: "CONFIRMED", attempts: 1 });
  expect(
    await admin("assessment_worker_slot").whereNotNull("fence"),
  ).toHaveLength(0);
  await expectCounts(id, 1);
  expect(
    await admin("assessment_provider_attempt").where("assessment_id", id),
  ).toHaveLength(3);
}, 12_000);

test("RabbitMQ dead-letters malformed and cross-tenant commands before applying effects", async () => {
  const id = await accept();
  await createDispatch(db).tick();
  const [delivery] = await outbox.claim(scopes.a);
  assert(delivery);
  const stop = await consumeAssessments(
    channel,
    createAssessmentHandler(db),
    () => {},
  );
  try {
    const options = {
      persistent: true,
      contentType: "application/json",
      messageId: delivery.envelope.messageId,
      correlationId: delivery.envelope.correlationId,
    };
    channel.publish(
      assessmentExchange,
      executeDestination,
      Buffer.from("not JSON"),
      options,
    );
    channel.publish(
      assessmentExchange,
      executeDestination,
      Buffer.from(
        JSON.stringify({
          ...delivery.envelope,
          tenantId: demoTenants.b,
          payload: { ...delivery.envelope.payload, tenantId: demoTenants.b },
        }),
      ),
      options,
    );
    const rejected: string[] = [];
    for (let count = 0; count < 2; count++) {
      const dead = await take(assessmentDlq);
      expect(dead.properties.headers?.["x-first-death-reason"]).toBe(
        "rejected",
      );
      rejected.push(dead.content.toString());
      channel.ack(dead);
    }
    expect(rejected).toEqual(
      expect.arrayContaining([
        "not JSON",
        expect.stringContaining(demoTenants.b),
      ]),
    );
    expect(
      await admin("inbox").where("message_id", delivery.envelope.messageId),
    ).toHaveLength(0);
    expect(await view(scopes.a, id)).toMatchObject({ status: "QUEUED" });
    expect(await view(scopes.b, id)).toBeUndefined();
    await expectCounts(id, 0);
  } finally {
    await stop();
    await expire([id]);
    await createDispatch(db).tick();
  }
}, 10_000);

test("an unroutable publish does not confirm storage and the relay can retry the same message", async () => {
  const id = await accept();
  await createDispatch(db).tick();
  const [first] = await outbox.claim(scopes.a);
  assert(first);
  const publishing = await broker.createConfirmChannel();
  const publish = createConfirmedPublisher(publishing);
  try {
    await channel.unbindQueue(
      assessmentConsumer,
      assessmentExchange,
      executeDestination,
    );
    await expect(publish(first)).rejects.toThrow("unroutable");
    expect(await outbox.defer(first)).toBe(1);
    expect(
      await admin("outbox_delivery")
        .where("message_id", first.envelope.messageId)
        .first(),
    ).toMatchObject({ status: "PENDING", confirmed_at: null });

    await channel.bindQueue(
      assessmentConsumer,
      assessmentExchange,
      executeDestination,
    );
    const second = await vi.waitFor(
      async () => {
        const [delivery] = await outbox.claim(scopes.a);
        assert(delivery);
        return delivery;
      },
      { timeout: 1800, interval: 80 },
    );
    expect(second.envelope).toEqual(first.envelope);
    expect(second.token).not.toBe(first.token);
    expect(await outbox.confirm(first)).toBe(0);
    await publish(second);
    expect(await outbox.confirm(second)).toBe(1);
    const received = await take(assessmentConsumer);
    const { job, correlationId } = parseAssessmentJob(received);
    expect(job.assessmentId).toBe(id);
    await createAssessmentHandler(db)(job, correlationId);
    channel.ack(received);
    await expectCounts(id, 1);
  } finally {
    await channel.bindQueue(
      assessmentConsumer,
      assessmentExchange,
      executeDestination,
    );
    await publishing.close();
  }
}, 10_000);

test("unexpected consumer failures redeliver within the quorum delivery limit", async () => {
  const id = await accept();
  await createDispatch(db).tick();
  const [delivery] = await outbox.claim(scopes.a);
  assert(delivery);
  const publishing = await broker.createConfirmChannel();
  const temporaryFailure = vi.fn(async () => {
    throw new Error("Synthetic database outage");
  });
  const stop = await consumeAssessments(channel, temporaryFailure, () => {});
  try {
    await createConfirmedPublisher(publishing)(delivery);
    await outbox.confirm(delivery);
    const dead = await take(assessmentDlq);
    expect(dead.properties.headers?.["x-first-death-reason"]).toBe(
      "delivery_limit",
    );
    expect(temporaryFailure.mock.calls.length).toBeGreaterThan(1);
    expect(temporaryFailure.mock.calls.length).toBeLessThanOrEqual(4);
    channel.ack(dead);
    expect(
      await admin("inbox").where("message_id", delivery.envelope.messageId),
    ).toHaveLength(0);
    await expectCounts(id, 0);
  } finally {
    await stop();
    await publishing.close();
    await expire([id]);
    await createDispatch(db).tick();
  }
}, 10_000);

test("a restarted scheduler finishes received and queued deadlines without broker consumption", async () => {
  const ids = await Promise.all([accept(), accept(), accept()]);
  const earlier = createDispatch(db);
  await earlier.tick();
  await earlier.tick();
  const state = await admin("assessment_execution").whereIn(
    "assessment_id",
    ids,
  );
  expect(state.map((row) => row.state).sort()).toEqual([
    "QUEUED",
    "QUEUED",
    "RECEIVED",
  ]);
  const queued = state.find((row) => row.fence);
  assert(queued);
  const delivery = await admin("outbox")
    .where("message_id", queued.fence)
    .first();
  await expire(ids);

  const restarted = createDispatch(db);
  await Promise.all([restarted.tick(), createDispatch(db).tick()]);
  const evaluator = vi.fn(evaluateSnapshot);
  await createAssessmentHandler(db, evaluator)(
    delivery.payload,
    delivery.correlation_id,
  );
  expect(evaluator).not.toHaveBeenCalled();
  for (const id of ids) {
    expect(await view(scopes.a, id)).toMatchObject({
      status: "ERROR",
      decision: null,
      decisionVersion: 1,
    });
    await expectCounts(id, 1);
  }
  expect(
    await admin("outbox_delivery").where("message_id", queued.fence).first(),
  ).toMatchObject({ status: "ABANDONED" });
  expect(
    await admin("assessment_tenant_load")
      .where("tenant_id", demoTenants.a)
      .first(),
  ).toMatchObject({ pending: 0, running: 0 });
  expect(
    await admin("assessment_worker_slot").whereNotNull("fence"),
  ).toHaveLength(0);
});

test("expired lease releases the slot, retries under a new fence and ignores the old job", async () => {
  const id = await accept();
  const dispatch = createDispatch(db);
  await dispatch.tick();
  const [old] = await outbox.claim(scopes.a);
  assert(old);
  await admin("assessment_execution")
    .where("assessment_id", id)
    .update({ lease_until: admin.raw("clock_timestamp()") });
  const restarted = createDispatch(db);
  await restarted.tick();
  expect(await work(id)).toMatchObject({
    state: "RECEIVED",
    fence: null,
    slot: null,
    last_lease_expired_at: expect.any(Date),
  });
  expect(await outbox.confirm(old)).toBe(0);
  await vi.waitFor(
    async () => {
      await restarted.tick();
      expect(await work(id)).toMatchObject({ state: "QUEUED", attempts: 2 });
    },
    { timeout: 2000, interval: 100 },
  );
  const [fresh] = await outbox.claim(scopes.a);
  assert(fresh);
  expect(fresh.envelope.payload.messageId).not.toBe(
    old.envelope.payload.messageId,
  );
  const evaluate = vi.fn(evaluateSnapshot);
  const handle = createAssessmentHandler(db, evaluate);
  await handle(old.envelope.payload, old.envelope.correlationId);
  expect(evaluate).not.toHaveBeenCalled();
  await handle(fresh.envelope.payload, fresh.envelope.correlationId);
  expect(evaluate).toHaveBeenCalledTimes(1);
  await expectCounts(id, 1);
});

test("bounded retries respect Retry-After and a late worker cannot change the scheduler outcome", async () => {
  const dispatch = createDispatch(db);
  const retryId = await accept();
  await dispatch.tick();
  const [first] = await outbox.claim(scopes.a);
  assert(first);
  await createAssessmentHandler(db, () => {
    throw new RetryableAssessmentError();
  })(first.envelope.payload, first.envelope.correlationId);
  expect(await work(retryId)).toMatchObject({ state: "RECEIVED", attempts: 1 });
  await vi.waitFor(
    async () => {
      await dispatch.tick();
      expect(await work(retryId)).toMatchObject({
        state: "QUEUED",
        attempts: 2,
      });
    },
    { timeout: 2000, interval: 100 },
  );
  const [second] = await outbox.claim(scopes.a);
  assert(second);
  await createAssessmentHandler(db, () => {
    throw new RetryableAssessmentError(60_000);
  })(second.envelope.payload, second.envelope.correlationId);
  expect(await view(scopes.a, retryId)).toMatchObject({
    status: "ERROR",
    decision: null,
  });
  expect(await work(retryId)).toMatchObject({ state: "FINISHED", attempts: 2 });

  const lateId = await accept();
  await dispatch.tick();
  const [late] = await outbox.claim(scopes.a);
  assert(late);
  let signalStart = () => {};
  const started = new Promise<void>((resolve) => {
    signalStart = resolve;
  });
  let releaseWorker = () => {};
  const release = new Promise<void>((resolve) => {
    releaseWorker = resolve;
  });
  const handling = createAssessmentHandler(db, async (snapshot, context) => {
    signalStart();
    await release;
    return evaluateSnapshot(snapshot, context);
  })(late.envelope.payload, late.envelope.correlationId);
  try {
    await started;
    expect(await work(lateId)).toMatchObject({ state: "RUNNING" });
    await expire([lateId]);
    await dispatch.tick();
  } finally {
    releaseWorker();
    await handling;
  }
  expect(await view(scopes.a, lateId)).toMatchObject({
    status: "ERROR",
    decision: null,
    decisionVersion: 1,
  });
  await expectCounts(lateId, 1);
  expect(
    await admin("assessment_worker_slot").whereNotNull("fence"),
  ).toHaveLength(0);
});

test("a saturated tenant cannot reserve the other tenant's capacity", async () => {
  const ids: string[] = [];
  const data = request();
  const key = randomUUID();
  ids.push((await store.create(scopes.a, key, data)).assessmentId);
  for (let i = 1; i < assessmentLimits.pendingPerTenant; i++)
    ids.push(await accept(scopes.a));
  await expect(
    store.create(scopes.other, randomUUID(), request()),
  ).rejects.toMatchObject({
    status: 429,
    code: "ASSESSMENT_CAPACITY_EXCEEDED",
  });
  expect((await store.create(scopes.a, randomUUID(), data)).assessmentId).toBe(
    ids[0],
  );
  const anotherTenant: IntegrationScope = {
    tenantId: "c7ed9a8c-d15e-45cd-9d31-cd539fe17403",
    integrationId: "worker-c",
    demo: null,
  };
  await admin("tenant").insert({
    id: anotherTenant.tenantId,
    name: "Synthetic merchant C",
  });
  await admin("assessment_policy_revision").insert({
    tenant_id: anotherTenant.tenantId,
    version: initialPolicy.version,
    definition: initialPolicy.definition,
  });
  await admin("assessment_policy_active").insert({
    tenant_id: anotherTenant.tenantId,
    version: initialPolicy.version,
  });
  const independent = [await accept(scopes.b), await accept(scopes.b)];
  const dispatch = createDispatch(db);
  await dispatch.tick();
  await dispatch.tick();
  const waiting = await accept(anotherTenant);
  await dispatch.tick();
  expect(
    await admin("assessment_tenant_load")
      .orderBy("tenant_id")
      .select("pending", "running"),
  ).toEqual([
    {
      pending: assessmentLimits.pendingPerTenant,
      running: assessmentLimits.runningPerTenant,
    },
    { pending: 2, running: 2 },
    { pending: 1, running: 0 },
  ]);
  expect(
    await admin("assessment_worker_slot").whereNotNull("fence"),
  ).toHaveLength(assessmentLimits.runningGlobal);
  const [job] = await outbox.claim(scopes.b);
  assert(job);
  await createAssessmentHandler(db)(
    job.envelope.payload,
    job.envelope.correlationId,
  );
  expect(await view(scopes.b, job.envelope.aggregateId)).toMatchObject({
    status: "COMPLETED",
    decision: "APPROVE",
  });
  await dispatch.tick();
  expect(await view(anotherTenant, waiting)).toMatchObject({
    status: "QUEUED",
  });
  await expire([...ids, ...independent, waiting]);
  await dispatch.tick();
  expect(
    await admin("assessment_tenant_load")
      .orderBy("tenant_id")
      .select("pending", "running"),
  ).toEqual([
    { pending: 0, running: 0 },
    { pending: 0, running: 0 },
    { pending: 0, running: 0 },
  ]);
}, 12_000);

test("an open provider circuit records a skipped call and does not affect another tenant", async () => {
  const dispatch = createDispatch(db);
  const handle = createAssessmentHandler(db);
  const source = { ...scopes.a, integrationId: "worker-provider-circuit-a" };
  const other = { ...scopes.b, integrationId: "worker-provider-circuit-b" };
  async function assess(scope: IntegrationScope, customerRef: string) {
    const { assessmentId } = await store.create(scope, randomUUID(), {
      ...request(),
      customerRef,
    });
    // Keep one attempt per assessment while preserving a full provider budget.
    await admin("assessment_snapshot")
      .where({ assessment_id: assessmentId })
      .update({
        deadline_at: admin.raw("clock_timestamp() + interval '1 second'"),
      });
    const reserved = await dispatch.reserve(scope);
    assert(reserved);
    await handle(reserved.command, reserved.correlationId);
    return assessmentId;
  }
  for (let count = 0; count < 3; count++) {
    const id = await assess(source, "synthetic-bureau-unavailable");
    expect(await view(source, id)).toMatchObject({
      status: "ERROR",
      decision: null,
    });
  }
  const blocked = await assess(source, "synthetic-visitor");
  const healthy = await assess(other, "synthetic-visitor");
  expect(await view(source, blocked)).toMatchObject({
    status: "ERROR",
    decision: null,
  });
  expect(await view(other, healthy)).toMatchObject({
    status: "COMPLETED",
    decision: "APPROVE",
  });
  expect(
    await admin("assessment_provider_attempt")
      .where({ assessment_id: blocked, provider: "bureau" })
      .first("status", "elapsed_ms", "circuit_open", "cost_units"),
  ).toEqual({
    status: "UNAVAILABLE",
    elapsed_ms: 0,
    circuit_open: true,
    cost_units: 0,
  });
  await expectCounts(blocked, 1);
  await expectCounts(healthy, 1);
});

test("the normal relay and separate worker process assessments end to end", async () => {
  const env = {
    DATABASE_URL: runtimeUrl,
    ASSESSMENT_TRANSPORT: "rabbitmq",
    RABBITMQ_URL: brokerUrl,
  };
  const api = createRuntime(env);
  const worker = spawn(process.execPath, ["apps/api/dist/worker.js"], {
    env: { ...process.env, ...env },
    stdio: "ignore",
  });
  const exited = once(worker, "exit");
  try {
    const id = await accept();
    api.startAssessments();
    await vi.waitFor(
      async () => {
        expect(worker.exitCode).toBeNull();
        expect(await view(scopes.a, id)).toMatchObject({
          status: "COMPLETED",
          decision: "APPROVE",
        });
      },
      { timeout: 5000, interval: 100 },
    );
    expect(
      await admin("outbox").where({ assessment_id: id, type: executeType }),
    ).toHaveLength(1);
    expect(await channel.checkQueue(assessmentConsumer)).toMatchObject({
      messageCount: 0,
    });
    await expectCounts(id, 1);
    expect(
      await admin("assessment_provider_attempt")
        .where("assessment_id", id)
        .orderBy("provider")
        .select("provider", "status", "attempt"),
    ).toEqual(
      ["bureau", "device", "risk"].map((provider) => ({
        provider,
        status: "OK",
        attempt: 1,
      })),
    );
  } finally {
    worker.kill("SIGTERM");
    await api.close();
    expect(await exited).toEqual([0, null]);
  }
}, 10_000);

test("a worker killed after a DAG provider receipt resumes under a new fence", async () => {
  const scope = {
    tenantId: randomUUID(),
    integrationId: "worker-workflow",
    demo: null,
  };
  const version = "synthetic-workflow-crash";
  const definition = workflowPolicy();
  await admin("tenant").insert({
    id: scope.tenantId,
    name: "Synthetic workflow tenant",
  });
  await admin("assessment_policy_revision").insert({
    tenant_id: scope.tenantId,
    version,
    definition: {
      ...definition,
      workflow: { ...definition.workflow, onMissing: "REVIEW" },
    },
  });
  await admin("assessment_policy_active").insert({
    tenant_id: scope.tenantId,
    version,
  });
  const id = await accept(scope);
  const dispatch = createDispatch(db);
  async function publishReserved() {
    const reservation = await dispatch.reserve(scope);
    assert(reservation);
    const [delivery] = await outbox.claim(scope);
    assert(delivery);
    const publisher = await broker.createConfirmChannel();
    try {
      await createConfirmedPublisher(publisher)(delivery);
      expect(await outbox.confirm(delivery)).toBe(1);
    } finally {
      await publisher.close();
    }
    return reservation;
  }

  const first = await publishReserved();
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    const { connect } = require("amqplib");
    const knex = require("knex");
    const { createAssessmentHandler, assessmentConsumer } = require("./apps/api/dist/assessments/dispatch.js");
    const { evaluateSnapshot } = require("./apps/api/dist/assessments/evaluation.js");
    const { parseAssessmentJob } = require("./apps/api/dist/messaging/rabbitmq.js");
    (async () => {
      const db = knex({ client: "pg", connection: process.env.ASSESSMENT_WORKER_DATABASE_URL });
      const channel = await (await connect(process.env.ASSESSMENT_WORKER_RABBITMQ_URL)).createChannel();
      await channel.consume(assessmentConsumer, async (message) => {
        const { job, correlationId } = parseAssessmentJob(message);
        const handle = createAssessmentHandler(db, (snapshot, context) => {
          const checkpoints = context.checkpoints;
          return evaluateSnapshot(snapshot, { ...context, checkpoints: {
            ...checkpoints,
            async saveProvider(receipt) {
              await checkpoints.saveProvider(receipt);
              if (receipt.provider === "bureau") process.kill(process.pid, "SIGKILL");
            }
          }});
        });
        await handle(job, correlationId);
        process.exit(2);
      });
    })().catch(() => process.exit(1));
  `,
    ],
    { stdio: "ignore", signal: AbortSignal.timeout(6500) },
  );
  expect(await once(child, "exit")).toEqual([null, "SIGKILL"]);
  await expectCounts(id, 0);
  const checkpointRows = () =>
    admin("assessment_workflow_checkpoint").where("assessment_id", id);
  expect(await checkpointRows().orderBy("node_id").pluck("node_id")).toEqual([
    "branch",
    "device",
    "input",
  ]);
  const receiptRows = () =>
    admin("assessment_provider_attempt")
      .where("assessment_id", id)
      .orderBy(["attempt", "provider"])
      .select("attempt", "provider", "status");
  expect(await receiptRows()).toEqual([
    { attempt: 1, provider: "bureau", status: "OK" },
    { attempt: 1, provider: "device", status: "OK" },
  ]);

  const redelivery = await take(assessmentConsumer);
  expect(redelivery.fields.redelivered).toBe(true);
  expect(redelivery.properties.messageId).toBe(first.command.messageId);
  const previousEvaluator = vi.fn(evaluateSnapshot);
  await createAssessmentHandler(db, previousEvaluator)(
    first.command,
    first.correlationId,
  );
  channel.ack(redelivery);
  expect(previousEvaluator).not.toHaveBeenCalled();
  await vi.waitFor(
    async () => expect(await dispatch.recoverOne(scope)).toBe(true),
    {
      timeout: 4000,
      interval: 100,
    },
  );
  await vi.waitFor(
    async () => {
      const row = await work(id);
      expect(row.state).toBe("RECEIVED");
      expect(new Date(row.available_at).getTime()).toBeLessThanOrEqual(
        Date.now(),
      );
    },
    { timeout: 1000, interval: 50 },
  );
  const next = await publishReserved();
  expect(next.command.messageId).not.toBe(first.command.messageId);
  const resumed = await take(assessmentConsumer);
  expect(resumed.properties.messageId).toBe(next.command.messageId);
  await createAssessmentHandler(db, async (snapshot, context) => {
    await expect(
      assessmentCheckpoints(db, scope, id, first.command.messageId, 1).saveNode(
        "obsolete",
        { reusable: true, ancestors: [], output: {} },
      ),
    ).rejects.toThrow("Workflow checkpoint fence was lost");
    return evaluateSnapshot(snapshot, context);
  })(next.command, next.correlationId);
  channel.ack(resumed);

  expect(await view(scope, id)).toMatchObject({
    status: "COMPLETED",
    decision: "APPROVE",
    decisionVersion: 1,
  });
  await expectCounts(id, 1);
  expect(await receiptRows()).toEqual([
    { attempt: 1, provider: "bureau", status: "OK" },
    { attempt: 1, provider: "device", status: "OK" },
    { attempt: 2, provider: "risk", status: "OK" },
  ]);
  expect(
    await checkpointRows()
      .where({ node_id: "input" })
      .select("attempt", "fence"),
  ).toEqual([{ attempt: 1, fence: first.command.messageId }]);
  expect(
    await checkpointRows().where({ node_id: "joined" }).first(),
  ).toMatchObject({
    attempt: 2,
    fence: next.command.messageId,
    reusable: true,
  });
  expect(
    await withIntegrationTransaction(
      db,
      { ...scope, integrationId: "other-integration" },
      (trx) =>
        trx("assessment_workflow_checkpoint")
          .where("assessment_id", id)
          .select("node_id"),
    ),
  ).toEqual([]);
  expect(
    await withIntegrationTransaction(db, scopes.b, (trx) =>
      trx("assessment_workflow_checkpoint")
        .where("assessment_id", id)
        .select("node_id"),
    ),
  ).toEqual([]);

  const pending = await store.create(scope, randomUUID(), {
    ...request(),
    context: { deviceRef: "synthetic-device-blocked" },
  });
  await publishReserved();
  const rejectedBranch = await take(assessmentConsumer);
  const { job, correlationId } = parseAssessmentJob(rejectedBranch);
  await createAssessmentHandler(db)(job, correlationId);
  channel.ack(rejectedBranch);
  expect(await view(scope, pending.assessmentId)).toMatchObject({
    status: "AWAITING_REVIEW",
    decision: "REVIEW",
  });
  expect(
    await admin("assessment_result")
      .where("assessment_id", pending.assessmentId)
      .first(),
  ).toMatchObject({
    score: 30,
    explanation: {
      missing: ["features.bureauScore"],
      scoreSource: "missing-signal-review-floor",
    },
  });
  expect(
    await admin("review_case")
      .where("assessment_id", pending.assessmentId)
      .first(),
  ).toMatchObject({ priority: 30 });
  expect(
    await admin("assessment_provider_attempt")
      .where("assessment_id", pending.assessmentId)
      .orderBy("provider")
      .pluck("provider"),
  ).toEqual(["device", "risk"]);
}, 11_000);
