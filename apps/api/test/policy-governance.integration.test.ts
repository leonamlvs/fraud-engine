import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { INestApplication } from "@nestjs/common";
import {
  chromium,
  expect as browserExpect,
  type Browser,
  type Page,
} from "@playwright/test";
import knex, { type Knex } from "knex";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app";
import { demoTenants } from "../src/assessments/policy-v1";
import {
  providerPipelineVersion,
  providerPolicy,
} from "../src/assessments/policy-v2";
import { workflowPipelineVersion } from "../src/assessments/workflow-definition";
import type { ValidatedAssessment } from "../src/persistence/assessment-acceptance";
import { withTenantTransaction } from "../src/persistence/tenant-context";
import { createRuntime } from "../src/runtime";
import { workflowPolicy } from "./fixtures/policy-workflow";

const port = Number(process.env.GOVERNANCE_PORT ?? "53402");
const origin = "http://127.0.0.1:" + port;
const issuer = `http://127.0.0.1:${process.env.KEYCLOAK_PORT ?? "8182"}/realms/fraud-engine-local`;
const api = origin + "/v1/admin/policies";
const simulationApi = origin + "/v1/simulations";
const subjects = {
  author: "61065d72-975d-4288-9087-f4291a350b3e",
  approver: "db6b7b6b-977d-464c-939a-8ef308fa4250",
  publisher: "6a150ade-0a88-4dd8-afa1-77808c27a26a",
};
const reason = "Synthetic policy validation";
const scope = {
  tenantId: demoTenants.a,
  integrationId: "policy-test-" + randomUUID(),
  demo: null,
};
function cases(expected: "APPROVE" | "DECLINE") {
  return [
    {
      name: "complete",
      expected,
      signals: {
        "features.ordersLastHour": 1,
        "features.deviceScore": 0,
        "features.bureauScore": 0,
        "features.riskScore": 0,
      },
    },
    {
      name: "missing-device",
      expected: null,
      signals: {
        "features.ordersLastHour": 1,
        "features.bureauScore": 0,
        "features.riskScore": 0,
      },
    },
  ];
}
function candidate(review: number) {
  return {
    ...providerPolicy.definition,
    thresholds: { review, decline: 70 },
    workflow: {
      version: 1,
      nodes: [
        { id: "input", type: "normalize", next: ["signals"] },
        {
          id: "signals",
          type: "enrich",
          fields: [
            "features.deviceScore",
            "features.bureauScore",
            "features.riskScore",
          ],
          next: ["rules"],
        },
        {
          id: "rules",
          type: "rules",
          ruleIds: [
            ...providerPolicy.definition.rules.map(({ id }) => id),
            "governance-risk-check",
          ],
          next: ["score"],
        },
        { id: "score", type: "score", next: ["decision"] },
        { id: "decision", type: "decision" },
      ],
    },
    rules: [
      ...providerPolicy.definition.rules,
      {
        id: "governance-risk-check",
        when: {
          op: "all",
          args: [
            { op: "exists", field: "features.riskScore" },
            {
              op: "any",
              args: [
                { op: "eq", field: "features.riskScore", value: 0 },
                { op: "gt", field: "features.riskScore", value: 0 },
              ],
            },
            {
              op: "not",
              arg: {
                op: "in",
                field: "features.ordersLastHour",
                values: Array.from(
                  { length: 970 },
                  (_, index) => Number.MAX_SAFE_INTEGER - index,
                ),
              },
            },
          ],
        },
        score: 90,
        action: "DECLINE",
        reason: "SYNTHETIC_GOVERNANCE",
      },
    ],
  };
}

let app: INestApplication;
let browser: Browser;
let admin: Knex;
let appDb: Knex;
let runtime: ReturnType<typeof createRuntime>;
let directory: string;
let grantsFile: string;

function database(name: string) {
  const value = process.env[name];
  assert(value && new URL(value).hostname === "127.0.0.1");
  return value;
}
function grant(approverTenant = demoTenants.a as string) {
  return writeFile(
    grantsFile,
    JSON.stringify([
      { subject: subjects.author, tenantId: demoTenants.a },
      { subject: subjects.approver, tenantId: approverTenant },
      { subject: subjects.publisher, tenantId: demoTenants.a },
    ]),
    { mode: 0o600 },
  );
}

beforeAll(async () => {
  const adminUrl = database("ASSESSMENT_HTTP_ADMIN_URL");
  const runtimeUrl = database("ASSESSMENT_HTTP_DATABASE_URL");
  admin = knex({ client: "pg", connection: adminUrl });
  appDb = knex({ client: "pg", connection: runtimeUrl });
  directory = await mkdtemp(join(tmpdir(), "fe-policy-"));
  grantsFile = join(directory, "policy-grants.json");
  await grant();
  runtime = createRuntime({
    DATABASE_URL: runtimeUrl,
    ADMIN_PUBLIC_ORIGIN: origin,
    ADMIN_OIDC_ISSUER: issuer,
    KEYCLOAK_OPERATOR_CLIENT_SECRET:
      process.env.KEYCLOAK_OPERATOR_CLIENT_SECRET,
    ADMIN_POLICY_GRANTS_FILE: grantsFile,
    NODE_ENV: "test",
  });
  app = await createApp(runtime);
  await app.listen(port, "127.0.0.1");
  browser = await chromium.launch();
}, 15_000);

afterAll(async () => {
  await browser?.close();
  await app?.close();
  await runtime?.close();
  await Promise.all([admin?.destroy(), appDb?.destroy()]);
  if (directory) {
    await rm(grantsFile, { force: true });
    await rmdir(directory);
  }
});

async function login(username: string, key: string, status = 200) {
  const password = process.env[key];
  assert(password);
  const page = await browser.newPage();
  page.setDefaultTimeout(6500);
  await page.goto(origin + "/admin/");
  await page.getByRole("link", { name: "Entrar com Keycloak" }).click();
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.locator("#kc-login").click();
  await browserExpect
    .poll(async () =>
      (await page.request.get(origin + "/admin/auth/session")).status(),
    )
    .toBe(status);
  return page;
}

async function get(page: Page, path = "", status = 200) {
  const response = await page.request.get(api + path);
  expect(response.status()).toBe(status);
  return response.json();
}

async function send(page: Page, path: string, data: unknown, status: number) {
  const response = await page.request.post(api + path, {
    data,
    headers: { Origin: origin },
  });
  expect(response.status(), path).toBe(status);
  return response.json();
}

function route(change: { id: string }) {
  return "/changes/" + change.id;
}
function action(
  page: Page,
  change: { id: string; digest: string },
  command: Record<string, unknown>,
  status = 200,
) {
  return send(
    page,
    route(change) + "/actions",
    { digest: change.digest, ...command },
    status,
  );
}

async function open(page: Page, id: string) {
  await page.reload();
  await page.getByRole("button", { name: id.slice(0, 8), exact: true }).click();
  await browserExpect(
    page.getByRole("heading", { name: "Proposta " + id.slice(0, 8) }),
  ).toBeVisible();
}

function payload(): ValidatedAssessment {
  return {
    schemaVersion: 1,
    requestId: randomUUID(),
    externalOrderId: randomUUID(),
    orderVersion: 1,
    customerRef: "synthetic-" + randomUUID(),
    totalMinor: 2000,
    currency: "BRL",
    payments: [
      {
        paymentId: "synthetic-card",
        method: "CARD",
        amountMinor: 2000,
        instrumentRef: "synthetic-card-01",
      },
    ],
    context: { deviceRef: "synthetic-device-01" },
  };
}

test("Keycloak operators propose, approve and activate policies with a permanent audit", async () => {
  const [author, reviewer, publisher, buyer] = await Promise.all([
    login("synthetic-policy-author", "KEYCLOAK_POLICY_AUTHOR_PASSWORD"),
    login("synthetic-policy-approver", "KEYCLOAK_POLICY_APPROVER_PASSWORD"),
    login("synthetic-policy-publisher", "KEYCLOAK_POLICY_PUBLISHER_PASSWORD"),
    login("synthetic-user", "KEYCLOAK_SYNTHETIC_PASSWORD", 403),
  ]);
  await get(buyer, "", 403);
  expect(
    (await author.request.get(origin + "/v1/admin/review-cases")).status(),
  ).toBe(404);
  const initial = (await get(author)).active;
  expect(initial.version).toBe(providerPolicy.version);
  expect(Buffer.byteLength(JSON.stringify(candidate(25)))).toBeGreaterThan(
    16 * 1024,
  );
  const invalidPolicy = await send(
    author,
    "/changes",
    {
      kind: "PUBLISH",
      baseActivationId: initial.activationId,
      definition: { ...candidate(25), thresholds: { review: 80, decline: 70 } },
      justification: reason,
    },
    400,
  );
  expect(invalidPolicy.code).toBe("INVALID_POLICY");
  const oversized = await send(
    author,
    "/changes",
    {
      kind: "PUBLISH",
      baseActivationId: initial.activationId,
      definition: { ...candidate(25), padding: "x".repeat(260 * 1024) },
      justification: reason,
    },
    413,
  );
  expect(oversized.code).toBe("PAYLOAD_TOO_LARGE");

  const draftButton = author.getByRole("button", {
    name: "Nova proposta",
    exact: true,
  });
  await browserExpect(draftButton).toBeVisible();
  await draftButton.click();
  await author
    .getByRole("textbox", { name: "Definição JSON" })
    .fill(JSON.stringify(candidate(28)));
  await author
    .getByRole("textbox", { name: "Justificativa da proposta" })
    .fill(reason);
  await author.getByRole("button", { name: "Salvar rascunho" }).click();
  await browserExpect(
    author.getByRole("heading", { name: "Diferenças" }),
  ).toBeVisible();
  const first = (await get(author)).changes[0];
  await author
    .getByRole("textbox", { name: "Definição JSON" })
    .fill(JSON.stringify(candidate(25)));
  await author.getByRole("button", { name: "Salvar alterações" }).click();
  await browserExpect
    .poll(async () => (await get(author, route(first))).digest)
    .not.toBe(first.digest);
  const edited = await get(author, route(first));
  expect(edited.diff).toContainEqual({
    path: "/thresholds/review",
    before: 30,
    after: 25,
  });
  expect(edited.diff).toContainEqual(
    expect.objectContaining({ path: "/workflow" }),
  );
  await action(
    author,
    first,
    { action: "submit", tests: cases("DECLINE") },
    409,
  );
  const invalidProof = await action(
    author,
    edited,
    { action: "submit", tests: cases("APPROVE") },
    422,
  );
  expect(invalidProof.code).toBe("POLICY_TEST_FAILED");
  await author
    .getByRole("textbox", { name: "Casos de teste JSON" })
    .fill(JSON.stringify(cases("DECLINE")));
  await author.getByRole("button", { name: "Solicitar aprovação" }).click();
  await browserExpect
    .poll(async () => (await get(author, route(first))).state)
    .toBe("PENDING_APPROVAL");
  expect(
    (
      await action(
        author,
        edited,
        { action: "approve", justification: reason },
        403,
      )
    ).code,
  ).toBe("POLICY_SEPARATION_REQUIRED");
  await action(
    author,
    edited,
    { action: "edit", definition: candidate(27), justification: reason },
    409,
  );
  const noOrigin = await reviewer.request.post(
    api + route(first) + "/actions",
    {
      data: { action: "approve", digest: edited.digest, justification: reason },
    },
  );
  expect(noOrigin.status()).toBe(403);
  expect(
    (
      await reviewer.request.get(api, {
        headers: { "X-Tenant-Id": demoTenants.b },
      })
    ).status(),
  ).toBe(403);

  try {
    await grant(demoTenants.b);
    expect((await get(reviewer)).active.version).toBe(providerPolicy.version);
    expect((await get(reviewer)).changes).toHaveLength(0);
    await get(reviewer, route(first), 404);
    await action(
      reviewer,
      edited,
      { action: "approve", justification: reason },
      404,
    );
  } finally {
    await grant();
  }

  await open(reviewer, first.id);
  await reviewer
    .getByRole("textbox", { name: "Justificativa da ação" })
    .fill(reason);
  await reviewer.getByRole("button", { name: "Aprovar proposta" }).click();
  await browserExpect
    .poll(async () => (await get(reviewer, route(first))).state)
    .toBe("APPROVED");
  await action(
    reviewer,
    edited,
    {
      action: "publish",
      expectedActivationId: initial.activationId,
      justification: reason,
    },
    403,
  );

  const draft = (
    definition: unknown,
    baseActivationId = initial.activationId,
  ) =>
    send(
      author,
      "/changes",
      { kind: "PUBLISH", baseActivationId, definition, justification: reason },
      201,
    );
  const second = await draft(candidate(26));
  await action(author, second, { action: "submit", tests: cases("DECLINE") });
  await action(reviewer, second, { action: "approve", justification: reason });

  const acceptedBefore = await runtime.assessments.create(
    scope,
    randomUUID(),
    payload(),
  );
  const publish = {
    action: "publish",
    expectedActivationId: initial.activationId,
    justification: reason,
  };
  const contenders = [edited, second];
  const responses = await Promise.all(
    contenders.map((change) =>
      publisher.request.post(api + route(change) + "/actions", {
        data: { digest: change.digest, ...publish },
        headers: { Origin: origin },
      }),
    ),
  );
  expect(responses.map((response) => response.status()).sort()).toEqual([
    200, 409,
  ]);
  const winningIndex = responses.findIndex((response) => response.ok());
  const winner = contenders[winningIndex];
  const loser = contenders[1 - winningIndex];
  const losingResponse = responses[1 - winningIndex];
  assert(losingResponse);
  expect((await losingResponse.json()).code).toBe("POLICY_ACTIVATION_CONFLICT");
  const current = (await get(publisher)).active;
  expect(current.version).toBe("policy-" + winner.id);
  expect((await action(publisher, winner, publish)).activationId).toBe(
    current.activationId,
  );
  expect(
    await admin("policy_activation").where({ change_id: winner.id }),
  ).toHaveLength(1);
  const acceptedAfter = await runtime.assessments.create(
    scope,
    randomUUID(),
    payload(),
  );
  for (let count = 0; count < 2; count++)
    expect(await runtime.assessments.runNext(scope)).toBe(true);
  expect(
    await runtime.assessments.read(scope, { id: acceptedBefore.assessmentId }),
  ).toMatchObject({ decision: "APPROVE" });
  expect(
    await runtime.assessments.read(scope, { id: acceptedAfter.assessmentId }),
  ).toMatchObject({ decision: "DECLINE" });
  const snapshots = await admin("assessment_snapshot").whereIn(
    "assessment_id",
    [acceptedBefore.assessmentId, acceptedAfter.assessmentId],
  );
  expect(
    snapshots.find((row) => row.assessment_id === acceptedBefore.assessmentId),
  ).toMatchObject({
    policy_version: initial.version,
    pipeline_version: providerPipelineVersion,
  });
  expect(
    snapshots.find((row) => row.assessment_id === acceptedAfter.assessmentId),
  ).toMatchObject({
    policy_version: current.version,
    pipeline_version: workflowPipelineVersion,
  });
  expect(
    await admin("assessment_workflow_checkpoint")
      .where("assessment_id", acceptedAfter.assessmentId)
      .orderBy("node_id")
      .pluck("node_id"),
  ).toEqual(["decision", "input", "rules", "score", "signals"]);

  const rollback = await send(
    author,
    "/changes",
    {
      kind: "ROLLBACK",
      baseActivationId: current.activationId,
      targetVersion: initial.version,
      justification: "Restore the previous approved definition",
    },
    201,
  );
  await action(author, rollback, { action: "submit", tests: cases("APPROVE") });
  await action(reviewer, rollback, {
    action: "approve",
    justification: reason,
  });
  await open(publisher, rollback.id);
  await publisher
    .getByRole("textbox", { name: "Justificativa da ação" })
    .fill(reason);
  await publisher.getByRole("button", { name: "Aplicar reversão" }).click();
  await browserExpect
    .poll(async () => (await get(publisher, route(rollback))).state)
    .toBe("PUBLISHED");
  const restored = (await get(publisher)).active;
  expect(restored).toMatchObject({
    version: initial.version,
    definition: initial.definition,
  });
  expect(restored.activationId).not.toBe(initial.activationId);
  const audit = await admin("policy_change_audit")
    .where({ change_id: rollback.id })
    .orderBy("position");
  expect(
    audit.map(({ action, actor_subject }) => [action, actor_subject]),
  ).toEqual([
    ["CREATED", subjects.author],
    ["SUBMITTED", subjects.author],
    ["APPROVED", subjects.approver],
    ["PUBLISHED", subjects.publisher],
  ]);
  expect(
    await admin("policy_activation").where({ change_id: rollback.id }).first(),
  ).toMatchObject({
    id: restored.activationId,
    version: initial.version,
    previous_id: current.activationId,
  });
  await action(publisher, loser, publish, 409);
  const rejected = await draft(candidate(29), restored.activationId);
  await action(author, rejected, { action: "submit", tests: cases("DECLINE") });
  await action(reviewer, rejected, { action: "reject", justification: reason });
  await action(
    publisher,
    rejected,
    { ...publish, expectedActivationId: restored.activationId },
    409,
  );
  expect((await get(reviewer, route(rejected))).history[0]).toMatchObject({
    action: "REJECTED",
    actor: subjects.approver,
  });
  await expect(
    withTenantTransaction(appDb, demoTenants.a, (trx) =>
      trx("assessment_policy_active")
        .where({ tenant_id: demoTenants.a })
        .update({ version: current.version }),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    admin("assessment_policy_revision")
      .where({ tenant_id: demoTenants.a, version: current.version })
      .delete(),
  ).rejects.toMatchObject({ code: "23514" });
}, 45_000);

test("the simulator compares immutable policies in the browser, enforces tenant quotas and only writes simulation data", async () => {
  const [author, reviewer, buyer] = await Promise.all([
    login("synthetic-policy-author", "KEYCLOAK_POLICY_AUTHOR_PASSWORD"),
    login("synthetic-policy-approver", "KEYCLOAK_POLICY_APPROVER_PASSWORD"),
    login("synthetic-user", "KEYCLOAK_SYNTHETIC_PASSWORD", 403),
  ]);
  const privateVersion = "simulation-tenant-b-" + randomUUID();
  const graphVersion = "simulation-graph-" + randomUUID();
  await admin("assessment_policy_revision").insert([
    {
      tenant_id: demoTenants.b,
      version: privateVersion,
      definition: providerPolicy.definition,
    },
    {
      tenant_id: demoTenants.a,
      version: graphVersion,
      definition: workflowPolicy(),
    },
  ]);
  const operationalTables = [
    "assessment_acceptance",
    "assessment_snapshot",
    "assessment_execution",
    "assessment_result",
    "assessment_provider_attempt",
    "assessment_workflow_checkpoint",
    "assessment_tenant_load",
    "velocity_occurrence",
    "assessment_policy_active",
    "assessment_policy_revision",
    "policy_activation",
    "policy_change_audit",
    "review_case",
    "outbox",
    "outbox_delivery",
    "inbox",
  ];
  const snapshot = () =>
    Promise.all(
      operationalTables.map((table) =>
        admin(table).orderByRaw("to_jsonb(??)::text", [table]).select("*"),
      ),
    );
  const before = await snapshot();
  const post = (page: Page, data: Record<string, unknown>) =>
    page.request.post(simulationApi, { data, headers: { Origin: origin } });
  const simulation = {
    aVersion: providerPolicy.version,
    bVersion: "synthetic-policy-v1",
    size: 1000,
    seed: 42,
    thresholds: { review: 29, decline: 30 },
  };
  expect((await buyer.request.get(simulationApi)).status()).toBe(403);
  expect((await post(buyer, simulation)).status()).toBe(403);
  expect(
    (await author.request.post(simulationApi, { data: simulation })).status(),
  ).toBe(403);
  expect(
    (
      await author.request.get(simulationApi, {
        headers: { "X-Tenant-Id": demoTenants.b },
      })
    ).status(),
  ).toBe(403);
  const options = await author.request.get(simulationApi);
  expect(options.status()).toBe(200);
  expect(options.headers()["cache-control"]).toBe("no-store");
  expect((await options.json()).revisions).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ version: privateVersion }),
    ]),
  );
  expect(
    (await post(author, { ...simulation, bVersion: privateVersion })).status(),
  ).toBe(404);
  expect((await post(author, { ...simulation, size: 10001 })).status()).toBe(
    400,
  );
  expect(
    (
      await post(author, {
        ...simulation,
        thresholds: { review: 70, decline: 70 },
      })
    ).status(),
  ).toBe(400);
  expect(
    (await post(author, { ...simulation, labels: ["FRAUD"] })).status(),
  ).toBe(400);
  expect(await admin("simulation_quota")).toHaveLength(0);

  await author.getByRole("tab", { name: "Simulação A/B" }).click();
  await browserExpect(
    author.getByRole("heading", { name: "Comparar políticas A/B" }),
  ).toBeVisible();
  await author.getByRole("combobox", { name: "Versão B" }).click();
  await author
    .getByRole("option", { name: "synthetic-policy-v1", exact: true })
    .click();
  await author
    .getByRole("spinbutton", { name: "Casos sintéticos" })
    .fill("1000");
  await author
    .getByRole("slider", { name: "Limite de revisão de B" })
    .press("ArrowLeft");
  await browserExpect(
    author.getByRole("slider", { name: "Limite de revisão de B" }),
  ).toHaveAttribute("aria-valuenow", "29");
  const decline = author.getByRole("slider", { name: "Limite de recusa de B" });
  await decline.press("Home");
  await browserExpect(decline).toHaveAttribute("aria-valuenow", "30");
  const responsePromise = author.waitForResponse(
    (response) =>
      response.url() === simulationApi &&
      response.request().method() === "POST",
  );
  await author.getByRole("button", { name: "Executar simulação" }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  expect(response.headers()["cache-control"]).toBe("no-store");
  const first = await response.json();
  expect(first.kind).toBe("SYNTHETIC_SIMULATION");
  expect(first.result.b.thresholds).toEqual(simulation.thresholds);
  expect(first.result.a.confusionMatrix).toEqual({
    tp: 175,
    fp: 310,
    tn: 302,
    fn: 20,
  });
  expect(first.result.b.confusionMatrix).toEqual({
    tp: 196,
    fp: 418,
    tn: 356,
    fn: 30,
  });
  await browserExpect(
    author.getByRole("table", { name: "Matriz de confusão" }),
  ).toHaveCount(2);
  await browserExpect(
    author.getByRole("table", {
      name: "Distribuição do score por classe real",
    }),
  ).toHaveCount(2);
  await browserExpect(
    author.getByRole("heading", { name: "Motivos acionados" }),
  ).toHaveCount(2);
  await author.setViewportSize({ width: 375, height: 800 });
  await browserExpect
    .poll(() => author.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(375);

  const again = await post(author, simulation);
  expect(again.status()).toBe(201);
  const second = await again.json();
  expect(second.result).toEqual(first.result);
  expect(second.runId).not.toBe(first.runId);
  expect(
    await admin("simulation_run").where({ id: first.runId }).first(),
  ).toMatchObject({
    tenant_id: demoTenants.a,
    actor_subject: subjects.author,
    report: first.result,
  });

  await admin("simulation_quota")
    .where({ tenant_id: demoTenants.a })
    .update({
      used: 19,
      window_start: admin.raw("clock_timestamp() + interval '5 minutes'"),
    });
  const raced = await Promise.all([
    post(author, simulation),
    post(author, simulation),
  ]);
  expect(raced.map((entry) => entry.status()).sort()).toEqual([201, 429]);
  expect(await raced.find((entry) => entry.status() === 429)!.json()).toEqual({
    code: "SIMULATION_QUOTA_EXHAUSTED",
  });
  expect(
    await admin("simulation_run").where({ tenant_id: demoTenants.a }),
  ).toHaveLength(3);

  try {
    await grant(demoTenants.b);
    expect(
      (
        await post(reviewer, { ...simulation, bVersion: privateVersion })
      ).status(),
    ).toBe(201);
    const isolated = await withTenantTransaction(appDb, demoTenants.b, (trx) =>
      trx("simulation_run").where({ id: first.runId }),
    );
    expect(isolated).toHaveLength(0);
  } finally {
    await grant();
  }
  await admin("simulation_quota")
    .where({ tenant_id: demoTenants.a })
    .update({
      window_start: admin.raw("clock_timestamp() - interval '10 minutes'"),
    });
  expect((await post(author, simulation)).status()).toBe(201);
  expect(
    await admin("simulation_quota")
      .where({ tenant_id: demoTenants.a })
      .first("used"),
  ).toEqual({ used: 1 });
  const graph = await post(author, { ...simulation, aVersion: graphVersion });
  expect(graph.status()).toBe(201);
  expect((await graph.json()).result.a.errors).toBeGreaterThan(0);
  expect(await snapshot()).toEqual(before);
}, 45_000);
