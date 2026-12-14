import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import type { AddressInfo } from "node:net";
import {
  callbackDestination,
  createCallbackRelay,
} from "../src/messaging/callback";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import knex, { type Knex } from "knex";
import request from "supertest";
import type { INestApplication } from "@nestjs/common";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../src/app";
import { demoTenants } from "../src/assessments/policy-v1";
import { providerPolicy } from "../src/assessments/policy-v2";
import {
  createAssessmentHandler,
  createDispatch,
} from "../src/assessments/dispatch";
import { evaluateSnapshot } from "../src/assessments/evaluation";
import { exerciseDisputeFeedback } from "../src/demo/dispute-feedback";
import { DemoGenerationUnavailable } from "../src/persistence/demo-session";
import { withTenantTransaction } from "../src/persistence/tenant-context";
import {
  acceptAssessment,
  type ValidatedAssessment,
} from "../src/persistence/assessment-acceptance";
import type { IntegrationScope } from "../src/persistence/integration-scope";
import { createRuntime } from "../src/runtime";

const base = "/v1/assessments";
const issuer = `http://127.0.0.1:${process.env.KEYCLOAK_PORT ?? "8182"}/realms/fraud-engine-local`;
const clientA = "fraud-engine-service-a";
const clientB = "fraud-engine-service-b";
const scopeA = {
  tenantId: demoTenants.a,
  integrationId: "assessment-test-a-" + randomUUID(),
  demo: null,
};
const scopeAOther = {
  ...scopeA,
  integrationId: "assessment-test-other-" + randomUUID(),
};
const feedbackScope = {
  ...scopeA,
  integrationId: "feedback-test-" + randomUUID(),
};
const demoSessions = [randomUUID(), randomUUID()];
const disputeSession = randomUUID();
const coordinatedScope = {
  ...scopeA,
  integrationId: "coordination-test-" + randomUUID(),
};
const coordinatedSession = randomUUID();
const scopeB = {
  tenantId: demoTenants.b,
  integrationId: "assessment-test-b-" + randomUUID(),
  demo: null,
};
let runtime: ReturnType<typeof createRuntime>;
let app: INestApplication;
let api: ReturnType<typeof request>;
let admin: Knex;
let appDb: Knex;
let directory: string;
let grantsFile: string;
let tokens: {
  a: string;
  b: string;
  read: string;
  write: string;
  wrongAudience: string;
  cancel: string;
};
let grants: {
  clientId: string;
  subject: string;
  tenantId: string;
  integrationId: string;
}[];

async function token(
  clientId: string,
  secret: string | undefined,
  scope: string,
) {
  assert(secret, "Disposable Keycloak credentials are required");
  const response = await fetch(issuer + "/protocol/openid-connect/token", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: secret,
      grant_type: "client_credentials",
      scope,
    }),
  });
  assert.equal(response.status, 200);
  const result = (await response.json()) as { access_token?: string };
  assert(result.access_token);
  return result.access_token;
}

function subject(token: string) {
  const encoded = token.split(".")[1];
  assert(encoded);
  const claim = JSON.parse(Buffer.from(encoded, "base64url").toString()) as {
    sub: string;
  };
  assert(claim.sub);
  return claim.sub;
}

beforeAll(async () => {
  const appUrl = process.env.ASSESSMENT_HTTP_DATABASE_URL;
  const adminUrl = process.env.ASSESSMENT_HTTP_ADMIN_URL;
  assert(
    appUrl && adminUrl,
    "Disposable PostgreSQL runtime and migration URLs are required",
  );
  for (const url of [appUrl, adminUrl])
    assert(["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname));
  admin = knex({ client: "pg", connection: adminUrl });
  appDb = knex({ client: "pg", connection: appUrl });
  directory = await mkdtemp(join(tmpdir(), "fe-assessments-"));
  grantsFile = join(directory, "grants.json");
  const secretA = process.env.KEYCLOAK_SERVICE_A_SECRET;
  const secretB = process.env.KEYCLOAK_SERVICE_B_SECRET;
  const [a, b, read, write, wrongAudience, cancel] = await Promise.all([
    token(
      clientA,
      secretA,
      "identity-audience assessments:read assessments:write",
    ),
    token(
      clientB,
      secretB,
      "identity-audience assessments:read assessments:write",
    ),
    token(clientA, secretA, "identity-audience assessments:read"),
    token(clientA, secretA, "identity-audience assessments:write"),
    token(clientA, secretA, "web-audience assessments:read"),
    token(clientB, secretB, "identity-audience assessments:cancel"),
  ]);
  tokens = { a, b, read, write, wrongAudience, cancel };
  grants = [
    {
      clientId: clientA,
      subject: subject(a),
      tenantId: scopeA.tenantId,
      integrationId: scopeA.integrationId,
    },
    {
      clientId: clientB,
      subject: subject(b),
      tenantId: scopeB.tenantId,
      integrationId: scopeB.integrationId,
    },
  ];
  runtime = createRuntime({
    ...process.env,
    DATABASE_URL: appUrl,
    ASSESSMENT_TRANSPORT: "postgres",
    SERVICE_AUTH_ISSUER: issuer,
    SERVICE_AUTH_GRANTS_FILE: grantsFile,
  });
  app = await createApp(runtime);
  api = request(app.getHttpServer());
}, 20_000);

beforeEach(() =>
  writeFile(grantsFile, JSON.stringify(grants), { mode: 0o600 }),
);

afterAll(async () => {
  try {
    await app?.close();
    await runtime?.close();
    if (admin) {
      await admin.transaction(async (trx) => {
        const integrations = [
          scopeA.integrationId,
          scopeAOther.integrationId,
          scopeB.integrationId,
          feedbackScope.integrationId,
          coordinatedScope.integrationId,
          ...(await trx("assessment_acceptance")
            .where({ session_id: disputeSession })
            .distinct()
            .pluck<string[]>("integration_id")),
        ];
        const executions = await trx("assessment_execution")
          .whereIn("integration_id", integrations)
          .delete()
          .returning<{ tenant_id: string; state: string }[]>([
            "tenant_id",
            "state",
          ]);
        for (const tenantId of [scopeA.tenantId, scopeB.tenantId]) {
          const pending = executions.filter(
            (row) => row.tenant_id === tenantId && row.state !== "FINISHED",
          ).length;
          if (pending)
            await trx("assessment_tenant_load")
              .where("tenant_id", tenantId)
              .decrement("pending", pending);
        }
        for (const table of [
          "feedback_request",
          "feedback_revision",
          "feedback_source",
          "outbox_delivery",
          "inbox",
          "outbox",
          "review_action",
          "review_case",
          "assessment_result",
          "assessment_provider_attempt",
          "assessment_snapshot",
          "velocity_occurrence",
          "idempotency_record",
          "assessment_acceptance",
        ]) {
          await trx(table).whereIn("integration_id", integrations).delete();
        }
        await trx("demo_coordinated_reset")
          .where({ session_id: coordinatedSession })
          .delete();
        await trx("demo_session_local")
          .whereIn("session_id", [
            ...demoSessions,
            coordinatedSession,
            disputeSession,
          ])
          .delete();
      });
    }
  } finally {
    await Promise.all([admin?.destroy(), appDb?.destroy()]);
    if (directory) {
      await rm(grantsFile, { force: true });
      await rmdir(directory);
    }
  }
});

function payload(customer = "synthetic-" + randomUUID()): ValidatedAssessment {
  return {
    schemaVersion: 1,
    requestId: randomUUID(),
    externalOrderId: randomUUID(),
    orderVersion: 1,
    customerRef: customer,
    totalMinor: 1200,
    currency: "BRL",
    payments: [
      {
        paymentId: "card-01",
        method: "CARD",
        amountMinor: 1000,
        instrumentRef: "synthetic-card-01",
      },
      { paymentId: "pix-01", method: "PIX", amountMinor: 200 },
    ],
    context: { deviceRef: "synthetic-device-01", regionCode: "BR-SP" },
  };
}

function post(body: unknown, key = randomUUID(), token = tokens.a) {
  return api
    .post(base)
    .auth(token, { type: "bearer" })
    .set("Idempotency-Key", key)
    .send(body as object);
}

function get(id: string, token = tokens.a) {
  return api.get(`${base}/${id}`).auth(token, { type: "bearer" });
}

async function processPending(scope: IntegrationScope = scopeA) {
  for (let i = 0; i < 20; i++) {
    if (!(await runtime.assessments.runNext(scope))) return;
  }
  throw new Error("Assessment test queue did not drain");
}

test("coordinated prepare fences an in-flight evaluation and releases its capacity once", async () => {
  const scope = (generation: number) => ({
    ...coordinatedScope,
    demo: { sessionId: coordinatedSession, generation },
  });
  const expires = new Date(Date.now() + 60_000).toISOString();
  const owner = "a".repeat(64);
  const phase = (id: string, generation: number, step: number) =>
    withTenantTransaction(appDb, scopeA.tenantId, async (trx) => {
      const {
        rows: [receipt],
      } = await trx.raw<{ rows: [{ ack: number }] }>(
        "SELECT public.coordinate_demo_reset(?, ?, ?, ?, ?, ?, ?) AS ack",
        [
          scopeA.tenantId,
          coordinatedSession,
          owner,
          id,
          generation,
          expires,
          step,
        ],
      );
      return receipt.ack;
    });
  const bootstrap = randomUUID();
  expect(await phase(bootstrap, 1, 2)).toBe(404);
  for (const step of [1, 2, 3])
    expect(await phase(bootstrap, 1, step)).toBe(200);
  const load = () =>
    admin("assessment_tenant_load")
      .where({ tenant_id: scopeA.tenantId })
      .first("pending", "running");
  const previous = (await load()) ?? { pending: 0, running: 0 };
  const assessment = payload();
  const accepted = await runtime.assessments.create(
    scope(1),
    assessment.requestId,
    assessment,
  );
  const job = await createDispatch(appDb).reserve(scope(1));
  assert(job);
  expect(job.command.demo).toEqual(scope(1).demo);
  let markEntered!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const release = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const handler = createAssessmentHandler(appDb, async (snapshot, context) => {
    markEntered();
    await release;
    return evaluateSnapshot(snapshot, context);
  });
  const finished = handler(job.command, job.correlationId);
  const rejected = expect(finished).rejects.toBeInstanceOf(
    DemoGenerationUnavailable,
  );
  try {
    await entered;
    expect(await load()).toEqual({
      pending: previous.pending + 1,
      running: previous.running + 1,
    });
    const resetId = randomUUID();
    expect(await phase(resetId, 2, 1)).toBe(200);
    expect(await phase(resetId, 2, 1)).toBe(200);
    expect(await phase(resetId, 2, 3)).toBe(409);
    await expect(
      runtime.assessments.read(scope(1), { id: accepted.assessmentId }),
    ).rejects.toBeInstanceOf(DemoGenerationUnavailable);
    await expect(
      runtime.assessments.read(scope(2), { id: accepted.assessmentId }),
    ).rejects.toBeInstanceOf(DemoGenerationUnavailable);
    expect(await load()).toEqual(previous);
    expect(
      await admin("assessment_worker_slot")
        .where({ fence: job.command.messageId })
        .first(),
    ).toBeUndefined();
    expect(
      await admin("outbox_delivery")
        .where({ message_id: job.command.messageId })
        .first(),
    ).toMatchObject({ status: "ABANDONED" });
    for (const step of [2, 3]) expect(await phase(resetId, 2, step)).toBe(200);
    const fresh = await runtime.assessments.create(
      scope(2),
      assessment.requestId,
      assessment,
    );
    expect(fresh.assessmentId).not.toBe(accepted.assessmentId);
    resume();
    await rejected;
    expect(
      await admin("assessment_result")
        .where({ assessment_id: accepted.assessmentId })
        .first(),
    ).toBeUndefined();
    await processPending(scope(2));
    expect(
      await runtime.assessments.read(scope(2), { id: fresh.assessmentId }),
    ).toMatchObject({ decision: "APPROVE", demoGenerationId: 2 });
    expect(await load()).toEqual(previous);
  } finally {
    resume();
    await Promise.allSettled([finished, rejected]);
  }
}, 15_000);

test("late feedback corrects mature rates without altering decisions or crossing RLS scopes", async () => {
  const [a, b] = await Promise.all([
    token(
      clientA,
      process.env.KEYCLOAK_SERVICE_A_SECRET,
      "identity-audience assessments:feedback",
    ),
    token(
      clientB,
      process.env.KEYCLOAK_SERVICE_B_SECRET,
      "identity-audience assessments:feedback",
    ),
  ]);
  await writeFile(
    grantsFile,
    JSON.stringify([
      { ...grants[0], integrationId: feedbackScope.integrationId },
      grants[1],
    ]),
    { mode: 0o600 },
  );
  const [approved, declined] = await Promise.all([
    post(payload()).expect(202),
    post({
      ...payload(),
      context: { deviceRef: "synthetic-device-blocked" },
    }).expect(202),
  ]);
  const assessmentId = approved.body.assessmentId as string;
  const declinedId = declined.body.assessmentId as string;
  await processPending(feedbackScope);
  const decisions = () =>
    admin("assessment_result")
      .whereIn("assessment_id", [assessmentId, declinedId])
      .orderBy("assessment_id");
  const original = await decisions();
  expect(original.map((row) => row.decision).sort()).toEqual([
    "APPROVE",
    "DECLINE",
  ]);

  const base = "/v1/feedback";
  const send = (body: object, key = randomUUID(), authorization = a) =>
    api
      .post(base)
      .auth(authorization, { type: "bearer" })
      .set("Idempotency-Key", key)
      .send(body);
  const analytics = (maturityDays = 0) =>
    api
      .get(`${base}/analytics?days=30&maturityDays=${maturityDays}`)
      .auth(a, { type: "bearer" })
      .expect(200);
  const externalFeedbackId = randomUUID();
  const feedback = {
    assessmentId,
    externalFeedbackId,
    revision: 1,
    observedAt: new Date().toISOString(),
    paymentRef: "card-01",
    evidence: "SYNTHETIC_OPERATOR",
    kind: "DISPUTE",
    label: null,
    dispute: {
      status: "OPEN",
      reason: "UNRECOGNIZED_TRANSACTION",
      amountMinor: 1000,
      currency: "BRL",
    },
  };
  const key = randomUUID();
  await send(feedback, key, tokens.a).expect(403);
  await send(feedback, key, b).expect(404);
  await send({ ...feedback, label: "FRAUD" }, key).expect(400);
  await send({ ...feedback, paymentRef: "unknown" }, key).expect(422);
  await send(feedback, key).expect(200, { externalFeedbackId, revision: 1 });
  await send(feedback, key).expect(200);
  await send(feedback).expect(200);
  await send(
    { ...feedback, dispute: { ...feedback.dispute, amountMinor: 200 } },
    key,
  ).expect(409);
  expect((await analytics()).body).toMatchObject({
    total: 2,
    matured: 2,
    unlabeledMatured: 2,
    disputed: 1,
    lostDisputes: 0,
    initialApproved: 1,
    initialDeclined: 1,
    confusionMatrix: { tp: 0, fp: 0, tn: 0, fn: 0 },
    falseNegativeRate: { value: null, denominator: 0 },
  });

  const final = {
    ...feedback,
    revision: 3,
    label: "FRAUD",
    dispute: { ...feedback.dispute, status: "LOST" },
  };
  await send(final).expect(200);
  await send({ ...final, revision: 2, label: "LEGITIMATE" }).expect(200);
  const legitimateDecline = {
    assessmentId: declinedId,
    externalFeedbackId: randomUUID(),
    revision: 1,
    observedAt: feedback.observedAt,
    paymentRef: null,
    evidence: "SYNTHETIC_SIMULATOR",
    kind: "OUTCOME",
    label: "LEGITIMATE",
  };
  await send(legitimateDecline).expect(200);
  expect((await analytics()).body).toMatchObject({
    disputed: 1,
    lostDisputes: 1,
    labeled: 2,
    confusionMatrix: { tp: 0, fp: 1, tn: 0, fn: 1 },
    falseNegativeRate: { value: 1, denominator: 1 },
    falsePositiveRate: { value: 1, denominator: 1 },
  });
  expect((await analytics(7)).body).toMatchObject({
    total: 2,
    matured: 0,
    labeled: 0,
    labelCoverage: { value: null, denominator: 0 },
  });

  await send({
    ...legitimateDecline,
    externalFeedbackId: randomUUID(),
    label: "FRAUD",
  }).expect(200);
  await send({
    ...final,
    revision: 4,
    label: "LEGITIMATE",
    dispute: { ...final.dispute, status: "WON" },
  }).expect(200);
  expect((await analytics()).body).toMatchObject({
    labeled: 1,
    conflicting: 1,
    lostDisputes: 0,
    labelCoverage: { value: 0.5, denominator: 2 },
    coverageByDecision: {
      approved: { value: 1, denominator: 1 },
      declined: { value: 0, denominator: 1 },
    },
    confusionMatrix: { tp: 0, fp: 0, tn: 1, fn: 0 },
  });
  expect(
    await admin("feedback_revision")
      .where({ external_id: externalFeedbackId })
      .orderBy("revision")
      .pluck("revision"),
  ).toEqual([1, 2, 3, 4]);
  expect(await decisions()).toEqual(original);
  expect(
    await appDb("feedback_revision").where({ external_id: externalFeedbackId }),
  ).toEqual([]);
  await expect(
    appDb("feedback_revision")
      .where({ external_id: externalFeedbackId })
      .update({ revision: 5 }),
  ).rejects.toMatchObject({ code: "42501" });
}, 15_000);

test("demo feedback records a dispute after approval and replays the same observations", async () => {
  const scope = {
    ...coordinatedScope,
    demo: { sessionId: disputeSession, generation: 1 },
  };
  await admin("demo_session_local").insert({
    tenant_id: scope.tenantId,
    session_id: disputeSession,
    current_generation: 1,
    state: "READY",
    seed_version: "test",
    expires_at: admin.raw("statement_timestamp() + interval '10 minutes'"),
  });
  const runId = randomUUID();
  const run = () =>
    exerciseDisputeFeedback(appDb, runtime.assessments, scope, { runId });
  expect(await run()).toEqual({ state: "PENDING" });
  const acceptance = await admin("assessment_acceptance")
    .where({ session_id: disputeSession })
    .first();
  expect(
    await runtime.assessments.runNext({
      ...scope,
      integrationId: acceptance.integration_id,
    }),
  ).toBe(true);
  const decision = () =>
    admin("assessment_result")
      .where({ assessment_id: acceptance.assessment_id })
      .first();
  const original = await decision();
  const report = await run();
  expect(report).toEqual({
    state: "COMPLETE",
    assessmentId: acceptance.assessment_id,
    decision: { value: "APPROVE", version: 1, unchanged: true },
    snapshots: [
      {
        disputes: 0,
        lostDisputes: 0,
        labeled: 0,
        matureAssessments: 1,
        falseNegatives: 0,
      },
      {
        disputes: 1,
        lostDisputes: 0,
        labeled: 0,
        matureAssessments: 1,
        falseNegatives: 0,
      },
      {
        disputes: 1,
        lostDisputes: 1,
        labeled: 1,
        matureAssessments: 1,
        falseNegatives: 1,
      },
    ],
  });
  expect(await run()).toEqual(report);
  expect(
    await admin("feedback_revision")
      .where({ session_id: disputeSession })
      .orderBy("revision")
      .pluck("revision"),
  ).toEqual([1, 2]);
  expect(await decision()).toEqual(original);
  await expect(
    exerciseDisputeFeedback(
      appDb,
      runtime.assessments,
      { ...scope, demo: { ...scope.demo, generation: 2 } },
      { runId },
    ),
  ).rejects.toThrow(DemoGenerationUnavailable);
});

test("HTTP rejects invalid scope, tenant overrides and malformed or oversized bodies before persistence", async () => {
  const assessment = payload();
  await api
    .post(base)
    .send(assessment)
    .expect(401, { code: "UNAUTHENTICATED" });
  await post(assessment, randomUUID(), tokens.read).expect(403, {
    code: "FORBIDDEN",
  });
  await get(randomUUID(), tokens.write).expect(403);
  await get(randomUUID(), tokens.wrongAudience)
    .expect(401)
    .expect("WWW-Authenticate", "Bearer");
  await post(assessment).set("X-Tenant-Id", demoTenants.b).expect(403);
  await post(assessment).set("X-Demo-Context", "unsigned").expect(403);
  for (const invalid of [
    { ...assessment, tenantId: demoTenants.b },
    { ...assessment, currency: "USD" },
    { ...assessment, totalMinor: 1201 },
    { ...assessment, totalMinor: 1.25 },
    { ...assessment, context: null },
    { ...assessment, customerRef: "raw-reference" },
    { ...assessment, context: { ...assessment.context, ordersLastHour: 0 } },
    {
      ...assessment,
      payments: assessment.payments.map(({ amountMinor }) => ({
        paymentId: "dupe",
        method: "PIX",
        amountMinor,
      })),
    },
    {
      ...assessment,
      payments: [{ paymentId: "card", method: "CARD", amountMinor: 1200 }],
    },
  ]) {
    await post(invalid).expect(400, { code: "INVALID_REQUEST" });
  }
  await api
    .post(base)
    .auth(tokens.a, { type: "bearer" })
    .set("Content-Type", "application/json")
    .send('{"schemaVersion":')
    .expect(400, { code: "INVALID_REQUEST" });
  await post({ ...assessment, padding: "x".repeat(16 * 1024) }).expect(413, {
    code: "PAYLOAD_TOO_LARGE",
  });
  expect(
    await admin("assessment_acceptance").where(
      "external_order_id",
      assessment.externalOrderId,
    ),
  ).toHaveLength(0);
});

test("acceptance and additional keys remain stable across repeats and authorization scopes", async () => {
  const assessment = payload();
  const key = randomUUID();
  const additional = randomUUID();
  const first = await post(assessment, key).expect(202);
  const id = first.body.assessmentId as string;
  expect(first.body).toMatchObject({
    status: "RECEIVED",
    tenantId: demoTenants.a,
    requestId: assessment.requestId,
    demoSessionId: null,
    demoGenerationId: null,
    orderVersion: 1,
  });
  const reordered = {
    ...assessment,
    payments: [...assessment.payments].reverse(),
  };
  const equivalents = await Promise.all([
    post(reordered, additional).expect(202),
    post(assessment).expect(202),
  ]);
  for (const reply of equivalents) expect(reply.body).toEqual(first.body);
  await post(assessment, additional).expect(202, first.body);
  await post({ ...assessment, requestId: randomUUID() }, key).expect(409, {
    code: "ASSESSMENT_CONFLICT",
  });
  await post(payload(), additional).expect(409);
  await get(id)
    .expect(200)
    .expect(({ body }) => {
      expect(body).toMatchObject({
        status: "RECEIVED",
        decision: null,
        decisionVersion: null,
        reasonCodes: [],
      });
    });
  await get(id, tokens.b).expect(404, { code: "ASSESSMENT_NOT_FOUND" });
  const [grantA, grantB] = grants;
  assert(grantA && grantB);
  await writeFile(
    grantsFile,
    JSON.stringify([grantA, { ...grantB, tenantId: demoTenants.a }]),
  );
  await get(id, tokens.b).expect(404);
  const other = await post(assessment, key, tokens.b).expect(202);
  expect(other.body.assessmentId).not.toBe(id);
  await writeFile(
    grantsFile,
    JSON.stringify([
      {
        ...grantB,
        tenantId: demoTenants.a,
        integrationId: scopeA.integrationId,
      },
    ]),
  );
  await get(id, tokens.b).expect(200);
  await get(id, tokens.a).expect(403);
  await writeFile(grantsFile, JSON.stringify(grants));
  await post(assessment, key, tokens.b)
    .expect(202)
    .expect(({ body }) => {
      expect(body.assessmentId).not.toBe(id);
      expect(body.tenantId).toBe(demoTenants.b);
    });
  const found = await api
    .get(base)
    .auth(tokens.a, { type: "bearer" })
    .query({ externalOrderId: assessment.externalOrderId, orderVersion: 1 })
    .expect(200);
  expect(found.body.assessmentId).toBe(id);
  expect(
    await admin("idempotency_record").where("assessment_id", id),
  ).toHaveLength(3);
  expect(
    await admin("velocity_occurrence").where("assessment_id", id),
  ).toHaveLength(1);
  expect(await admin("outbox").where("assessment_id", id)).toHaveLength(1);
  expect(
    await appDb("assessment_snapshot").where("assessment_id", id),
  ).toHaveLength(0);
  await processPending();
  await processPending(scopeB);
});

test("five accepted occurrences apply the pinned velocity rule, with distinct decline and technical error", async () => {
  const customer = "synthetic-" + randomUUID();
  const items = Array.from({ length: 5 }, () => payload(customer));
  const receipts = await Promise.all(
    items.map((item) => post(item).expect(202)),
  );
  await Promise.all(
    receipts.map((receipt, index) =>
      post(items[index]).expect(202, receipt.body),
    ),
  );
  const acceptedIds = receipts.map(({ body }) => body.assessmentId as string);
  const [first, , , , fifth] = await admin("assessment_snapshot")
    .whereIn("assessment_id", acceptedIds)
    .orderBy("orders_last_hour")
    .pluck<string[]>("assessment_id");
  assert(first && fifth);
  const blocked = await post({
    ...payload(customer),
    context: { deviceRef: "synthetic-device-blocked" },
  }).expect(202);
  const missing = await post({ ...payload(), context: {} }).expect(202);
  await Promise.all([
    runtime.assessments.runNext(scopeA),
    runtime.assessments.runNext(scopeA),
  ]);
  await processPending();
  await get(first)
    .expect(200)
    .expect(({ body }) =>
      expect(body).toMatchObject({
        status: "COMPLETED",
        decision: "APPROVE",
        decisionVersion: 1,
        reasonCodes: ["RISK_APPROVED"],
      }),
    );
  await get(fifth)
    .expect(200)
    .expect(({ body }) => {
      expect(body).toMatchObject({
        status: "AWAITING_REVIEW",
        decision: "REVIEW",
        decisionVersion: 1,
        reasonCodes: ["MANUAL_REVIEW"],
      });
      expect(body.score).toBeUndefined();
    });
  await get(blocked.body.assessmentId)
    .expect(200)
    .expect(({ body }) => {
      expect(body.decision).toBe("DECLINE");
    });
  await get(missing.body.assessmentId)
    .expect(200)
    .expect(({ body }) => {
      expect(body).toMatchObject({
        status: "ERROR",
        decision: null,
        decisionVersion: 1,
        reasonCodes: ["ASSESSMENT_ERROR"],
      });
    });
  expect(
    await admin("assessment_snapshot")
      .whereIn("assessment_id", acceptedIds)
      .orderBy("orders_last_hour")
      .pluck("orders_last_hour"),
  ).toEqual(["1", "2", "3", "4", "5"]);
  const review = await admin("assessment_result")
    .where("assessment_id", fifth)
    .first();
  expect(review).toMatchObject({
    score: 30,
    explanation: {
      reasons: [{ id: "velocity-review", reason: "HIGH_VELOCITY" }],
    },
  });
  expect(
    await admin("outbox").where({
      assessment_id: fifth,
      type: "risk.decision.v1",
    }),
  ).toMatchObject([
    {
      payload: {
        ...(await get(fifth)).body,
        type: "risk.decision.v1",
        schemaVersion: 1,
      },
    },
  ]);
  expect(
    await admin("assessment_result").where("assessment_id", first),
  ).toHaveLength(1);
}, 15_000);

test("versioned providers persist normalized attempts and fail closed within the worker retry budget", async () => {
  const fixtures = [
    {
      customer: "synthetic-bureau-adverse",
      decision: "REVIEW",
      statuses: ["OK"],
    },
    {
      customer: "synthetic-bureau-invalid",
      decision: null,
      statuses: ["INVALID"],
    },
    {
      customer: "synthetic-bureau-rate-limited",
      decision: null,
      statuses: ["RATE_LIMITED"],
    },
    {
      customer: "synthetic-bureau-retry",
      decision: "APPROVE",
      statuses: ["RATE_LIMITED", "OK"],
    },
    {
      customer: "synthetic-bureau-timeout",
      decision: null,
      statuses: ["TIMEOUT", "TIMEOUT", "TIMEOUT"],
    },
    {
      customer: "synthetic-bureau-unavailable",
      decision: null,
      statuses: ["UNAVAILABLE", "UNAVAILABLE", "UNAVAILABLE"],
      independentTenant: true,
    },
  ] as const;
  const accepted = await Promise.all(
    fixtures.map(async (fixture) => {
      // Timeout and outage are independent retry controls, each with its own breaker scope.
      const token = "independentTenant" in fixture ? tokens.b : tokens.a;
      return {
        ...fixture,
        token,
        id: (
          await post(payload(fixture.customer), randomUUID(), token).expect(202)
        ).body.assessmentId as string,
      };
    }),
  );

  await vi.waitFor(
    async () => {
      await processPending();
      await processPending(scopeB);
      expect(
        await admin("assessment_result").whereIn(
          "assessment_id",
          accepted.map(({ id }) => id),
        ),
      ).toHaveLength(accepted.length);
    },
    { timeout: 4500, interval: 80 },
  );

  for (const { id, decision, statuses, token } of accepted) {
    const current = await get(id, token).expect(200);
    expect(current.body).toMatchObject({ decision, decisionVersion: 1 });
    expect(current.body).not.toHaveProperty("providers");
    const records = await admin("assessment_provider_attempt")
      .where({ assessment_id: id, provider: "bureau" })
      .orderBy("attempt");
    expect(records.map(({ status }) => status)).toEqual(statuses);
    for (const [index, entry] of records.entries()) {
      expect(entry).toMatchObject({
        attempt: index + 1,
        provider_version: "synthetic-v1",
        cost_units: 1,
        circuit_open: false,
      });
      expect(entry.elapsed_ms).toBeGreaterThanOrEqual(0);
      if (entry.status !== "OK") expect(entry.score).toBeNull();
    }
    const messages = await admin("outbox").where({
      assessment_id: id,
      type: "risk.decision.v1",
    });
    expect(messages).toHaveLength(1);
    expect(messages[0].payload).not.toHaveProperty("providers");
  }
  const first = accepted[0];
  assert(first);
  const forbidden = await appDb("assessment_provider_attempt").where(
    "assessment_id",
    first.id,
  );
  expect(forbidden).toHaveLength(0);
}, 10_000);

test("the PostgreSQL scheduler runs the provider pipeline without a broker", async () => {
  const worker = createRuntime({
    DATABASE_URL: process.env.ASSESSMENT_HTTP_DATABASE_URL,
    ASSESSMENT_TRANSPORT: "postgres",
  });
  try {
    const result = await post(payload("synthetic-bureau-adverse")).expect(202);
    const id = result.body.assessmentId as string;
    worker.startAssessments();
    await vi.waitFor(
      async () => {
        expect((await get(id).expect(200)).body).toMatchObject({
          status: "AWAITING_REVIEW",
          decision: "REVIEW",
        });
      },
      { timeout: 3500, interval: 100 },
    );
    expect(
      await admin("assessment_provider_attempt").where("assessment_id", id),
    ).toHaveLength(3);
  } finally {
    await worker.close();
  }
});

test("velocity preserves the lower bound, timestamp ties and its accept cutoff across retries", async () => {
  const customer = "synthetic-" + randomUUID();
  const before = await post(payload(customer)).expect(202);
  const inside = await post(payload(customer)).expect(202);
  const at = await post(payload(customer)).expect(202);
  const cutoffTime = "2090-01-01T12:00:00.000123Z";
  const occurrences = (id: string) =>
    admin("velocity_occurrence").where("assessment_id", id);
  await occurrences(before.body.assessmentId).update({
    accepted_at: admin.raw("?::timestamptz - interval '1 hour'", [cutoffTime]),
    observed_at: admin.raw("?::timestamptz - interval '1 hour'", [cutoffTime]),
  });
  await occurrences(inside.body.assessmentId).update({
    accepted_at: admin.raw(
      "?::timestamptz - interval '1 hour' + interval '1 microsecond'",
      [cutoffTime],
    ),
  });
  await occurrences(at.body.assessmentId).update({ accepted_at: cutoffTime });

  const input = payload(customer);
  const key = randomUUID();
  const tied = await post(input, key).expect(202);
  const id = tied.body.assessmentId as string;
  const batch = await Promise.all(
    Array.from({ length: 3 }, () => post(payload(customer)).expect(202)),
  );
  await post(input, key).expect(202, tied.body);
  await post(input, randomUUID()).expect(202, tied.body);

  const [cutoff] = await occurrences(id).select(
    "accepted_seq",
    admin.raw("accepted_at = ?::timestamptz AS same_timestamp", [cutoffTime]),
    admin.raw("observed_at < accepted_at AS clock_was_behind"),
  );
  expect(cutoff).toEqual({
    accepted_seq: "4",
    same_timestamp: true,
    clock_was_behind: true,
  });
  const laterIds = batch.map(({ body }) => body.assessmentId);
  const later = await admin("velocity_occurrence")
    .whereIn("assessment_id", laterIds)
    .orderBy("accepted_seq")
    .pluck("accepted_seq");
  expect(later).toEqual(["5", "6", "7"]);
  expect(await occurrences(id)).toHaveLength(1);

  // Recompute against the persisted cutoff rather than the latest row of the subject.
  const {
    rows: [baseline],
  } = await admin.raw(
    `
    SELECT count(*)::text AS count
    FROM velocity_occurrence AS cutoff
    JOIN velocity_occurrence AS subject USING (tenant_id, session_id, generation, integration_id, subject_hash)
    WHERE cutoff.assessment_id = ?
      AND subject.accepted_at > cutoff.accepted_at - interval '1 hour'
      AND (subject.accepted_at, subject.accepted_seq) <= (cutoff.accepted_at, cutoff.accepted_seq)
  `,
    [id],
  );
  await processPending();
  expect(baseline.count).toBe("3");
  expect(
    await admin("assessment_snapshot").where("assessment_id", id).first(),
  ).toMatchObject({ orders_last_hour: baseline.count });
  expect(await get(id).expect(200)).toMatchObject({
    body: { decision: "APPROVE", decisionVersion: 1 },
  });
  expect(
    await admin("assessment_snapshot")
      .whereIn("assessment_id", laterIds)
      .orderBy("orders_last_hour")
      .pluck("orders_last_hour"),
  ).toEqual(["4", "5", "6"]);
  expect(
    await admin("assessment_result")
      .whereIn("assessment_id", laterIds)
      .orderBy("score")
      .pluck("decision"),
  ).toEqual(["APPROVE", "REVIEW", "REVIEW"]);
});

test("a worker retry evaluates its original velocity after newer work finishes", async () => {
  const customer = "synthetic-bureau-retry";
  const acceptedFirst = await runtime.assessments.create(
    scopeAOther,
    randomUUID(),
    payload(customer),
  );
  const id = acceptedFirst.assessmentId;
  const execution = () =>
    admin("assessment_execution").where("assessment_id", id);
  await processPending(scopeAOther);
  expect(await execution().first()).toMatchObject({
    attempts: 1,
    state: "RECEIVED",
  });
  await execution().update({
    available_at: admin.raw("clock_timestamp() + interval '6 seconds'"),
  });
  const accepted = await Promise.all(
    Array.from({ length: 4 }, () =>
      runtime.assessments.create(scopeAOther, randomUUID(), payload(customer)),
    ),
  );
  const ids = accepted.map(({ assessmentId }) => assessmentId);
  await vi.waitFor(
    async () => {
      await processPending(scopeAOther);
      expect(
        await admin("assessment_result").whereIn("assessment_id", ids),
      ).toHaveLength(4);
    },
    { timeout: 4000, interval: 80 },
  );
  expect(
    await admin("assessment_result")
      .whereIn("assessment_id", ids)
      .where("decision", "REVIEW"),
  ).toHaveLength(1);
  expect(await execution().first()).toMatchObject({
    attempts: 1,
    state: "RECEIVED",
  });

  await execution().update({ available_at: admin.raw("clock_timestamp()") });
  await processPending(scopeAOther);
  const persisted = await admin("assessment_snapshot")
    .where("assessment_id", id)
    .first();
  expect(persisted.orders_last_hour).toBe("1");
  expect(await runtime.assessments.read(scopeAOther, { id })).toMatchObject({
    decision: "APPROVE",
    decisionVersion: 1,
  });
  expect(await execution().first()).toMatchObject({
    attempts: 2,
    state: "FINISHED",
  });
});

test("velocity namespaces isolate each tenant, integration, subject, session and generation", async () => {
  const [firstSession, otherSession] = demoSessions;
  assert(firstSession && otherSession);
  const first = { ...scopeA, demo: { sessionId: firstSession, generation: 1 } };
  const anotherSession = {
    ...scopeA,
    demo: { sessionId: otherSession, generation: 1 },
  };
  await admin("demo_session_local").insert(
    demoSessions.map((session_id) => ({
      tenant_id: scopeA.tenantId,
      session_id,
      current_generation: 1,
      state: "READY",
      seed_version: "synthetic",
      expires_at: admin.raw("clock_timestamp() + interval '1 hour'"),
    })),
  );
  const customer = "synthetic-" + randomUUID();
  const add = async (scope: IntegrationScope, subjectRef = customer) => {
    const accepted = await runtime.assessments.create(
      scope,
      randomUUID(),
      payload(subjectRef),
    );
    const snapshot = await admin("assessment_snapshot")
      .where("assessment_id", accepted.assessmentId)
      .first();
    expect(snapshot).toMatchObject({
      tenant_id: scope.tenantId,
      integration_id: scope.integrationId,
      generation: String(scope.demo?.generation ?? 0),
    });
    return snapshot.orders_last_hour;
  };
  expect(await add(scopeA)).toBe("1");
  expect(await add(scopeA)).toBe("2");
  expect(await add(scopeA, "synthetic-" + randomUUID())).toBe("1");
  expect(await add(scopeAOther)).toBe("1");
  expect(await add({ ...scopeA, tenantId: scopeB.tenantId })).toBe("1");
  expect(await add(first)).toBe("1");
  expect(await add(first)).toBe("2");
  expect(await add(anotherSession)).toBe("1");
  await admin("demo_session_local")
    .where({ tenant_id: scopeA.tenantId, session_id: firstSession })
    .update({ current_generation: 2 });
  await expect(add(first)).rejects.toThrow(
    "Demo session generation is unavailable",
  );
  expect(
    await add({ ...first, demo: { sessionId: firstSession, generation: 2 } }),
  ).toBe("1");
  expect(await add(scopeA)).toBe("3");
});

test("published policy definitions stay immutable and expired work reports its pinned version", async () => {
  const expired = await post(payload()).expect(202);
  await expect(
    admin("assessment_policy_revision")
      .where({ tenant_id: demoTenants.a, version: providerPolicy.version })
      .update({
        definition: {
          ...providerPolicy.definition,
          thresholds: { review: 20, decline: 80 },
        },
      }),
  ).rejects.toMatchObject({ code: "23514" });
  await admin("assessment_snapshot")
    .where("assessment_id", expired.body.assessmentId)
    .update({ deadline_at: admin.fn.now() });
  await processPending();
  await get(expired.body.assessmentId)
    .expect(200)
    .expect(({ body }) =>
      expect(body).toMatchObject({ status: "ERROR", decision: null }),
    );
  const persisted = await admin("assessment_result")
    .where("assessment_id", expired.body.assessmentId)
    .first();
  expect(persisted.explanation).toMatchObject({
    error: "DEADLINE_EXCEEDED",
    policyVersion: providerPolicy.version,
  });
});

test("a legacy acceptance keeps its identity and reports missing evidence without inventing velocity", async () => {
  const assessment = payload();
  const key = randomUUID();
  const { assessmentId } = await acceptAssessment(
    appDb,
    {
      ...scopeA,
      payload: assessment,
      idempotencyKey: key,
      expiresAt: new Date(Date.now() + 100_000),
    },
    async () => {},
  );
  await post(assessment, key)
    .expect(202)
    .expect(({ body }) => expect(body.assessmentId).toBe(assessmentId));
  await post(assessment).expect(202);
  await get(assessmentId)
    .expect(200)
    .expect(({ body }) =>
      expect(body).toMatchObject({ status: "ERROR", decision: null }),
    );
  expect(
    await admin("velocity_occurrence").where("assessment_id", assessmentId),
  ).toHaveLength(0);
  expect(
    await admin("assessment_result").where("assessment_id", assessmentId),
  ).toHaveLength(1);
});

test("authorized cancellation before and after review publishes a monotonic technical outcome", async () => {
  const initial = await post(payload(), randomUUID(), tokens.b).expect(202);
  const id = initial.body.assessmentId as string;
  const cancel = (target: string, auth = tokens.cancel) =>
    api
      .post(`/internal/assessments/${target}/cancel`)
      .auth(auth, { type: "bearer" });
  await cancel(id, tokens.b).expect(403);
  await cancel(id).expect(204);
  await cancel(id).expect(204);
  await get(id, tokens.b)
    .expect(200)
    .expect(({ body }) =>
      expect(body).toMatchObject({
        status: "CANCELLED",
        decision: null,
        decisionVersion: 1,
      }),
    );

  const subject = "synthetic-" + randomUUID();
  let reviewed = "";
  for (let count = 0; count < 5; count++) {
    const response = await post(
      payload(subject),
      randomUUID(),
      tokens.b,
    ).expect(202);
    reviewed = response.body.assessmentId as string;
  }
  await processPending(scopeB);
  await get(reviewed, tokens.b)
    .expect(200)
    .expect(({ body }) =>
      expect(body).toMatchObject({
        status: "AWAITING_REVIEW",
        decisionVersion: 1,
      }),
    );
  const cases = admin("review_case").where({ assessment_id: reviewed });
  const opened = await cases.clone().first();
  expect(opened).toMatchObject({ state: "OPEN", queue: "default", fence: "0" });
  expect(opened.sla_at.getTime() - opened.opened_at.getTime()).toBe(
    15 * 60_000,
  );
  await cancel(reviewed).expect(204);
  expect(await cases.first()).toMatchObject({ state: "CANCELLED", fence: "1" });
  expect(
    await admin("review_action").where({ assessment_id: reviewed }),
  ).toMatchObject([{ action: "CANCELLED", actor_subject: null, fence: "1" }]);
  await get(reviewed, tokens.b)
    .expect(200)
    .expect(({ body }) =>
      expect(body).toMatchObject({
        status: "CANCELLED",
        decision: null,
        decisionVersion: 2,
        reasonCodes: ["ASSESSMENT_CANCELLED"],
      }),
    );
  const outbox = await admin("outbox")
    .where({ assessment_id: reviewed, type: "risk.decision.v1" })
    .orderBy("aggregate_version");
  expect(
    outbox.map((row) => [row.payload.status, row.payload.decisionVersion]),
  ).toEqual([
    ["AWAITING_REVIEW", 1],
    ["CANCELLED", 2],
  ]);
});

test("callback relay signs raw bytes and retries the same event after an unsuccessful receipt", async () => {
  const accepted = await post(payload(), randomUUID(), tokens.b).expect(202);
  await processPending(scopeB);
  const row = await admin("outbox")
    .where({
      assessment_id: accepted.body.assessmentId,
      type: "risk.decision.v1",
    })
    .orderBy("aggregate_version")
    .first();
  assert(row);
  const secret = randomBytes(32);
  const delivered: { raw: string; verified: boolean }[] = [];
  const receiver = createServer((req, res) => {
    void (async () => {
      const raw = await text(req);
      const timestamp = String(req.headers["x-webhook-timestamp"]);
      const expected = createHmac("sha256", secret)
        .update(timestamp + ".")
        .update(raw)
        .digest("hex");
      const verified =
        req.headers["x-webhook-signature"] === expected &&
        req.headers["x-webhook-key-id"] === "test-rotation-key";
      const event = JSON.parse(raw) as { eventId: string };
      if (event.eventId === row.message_id) {
        delivered.push({ raw, verified });
        if (delivered.length === 1) {
          res.writeHead(503).end();
          return;
        }
      }
      res.writeHead(204).end();
    })().catch(() => res.writeHead(500).end());
  });
  await new Promise<void>((resolve) =>
    receiver.listen(0, "127.0.0.1", resolve),
  );
  const endpoint = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/v1/webhooks/risk`;
  const relay = createCallbackRelay(
    appDb,
    [{ scope: scopeB, endpoint, keyId: "test-rotation-key", secret }],
    () => {},
  );
  try {
    await vi.waitFor(
      async () => {
        await relay();
        expect(delivered).toHaveLength(2);
      },
      { timeout: 4000, interval: 125 },
    );
    expect(delivered[0]).toEqual(delivered[1]);
    expect(delivered[0]?.verified).toBe(true);
    expect(
      await admin("outbox_delivery")
        .where({ message_id: row.message_id, destination: callbackDestination })
        .first(),
    ).toMatchObject({ status: "CONFIRMED", attempts: 2 });
  } finally {
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("the runtime sweep processes persisted work through registry scopes without HTTP retries", async () => {
  const item = await post(payload()).expect(202);
  runtime.startAssessments();
  await vi.waitFor(
    async () => {
      const response = await get(item.body.assessmentId).expect(200);
      expect(response.body).toMatchObject({
        status: "COMPLETED",
        decision: "APPROVE",
      });
    },
    { timeout: 4000, interval: 300 },
  );
});
