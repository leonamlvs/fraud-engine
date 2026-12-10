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
import { providerPolicy } from "../src/assessments/policy-v2";
import type { ValidatedAssessment } from "../src/persistence/assessment-acceptance";
import { withTenantTransaction } from "../src/persistence/tenant-context";
import { createRuntime } from "../src/runtime";

const port = Number(process.env.GOVERNANCE_PORT ?? "53402");
const origin = "http://127.0.0.1:" + port;
const issuer = `http://127.0.0.1:${process.env.KEYCLOAK_PORT ?? "8182"}/realms/fraud-engine-local`;
const api = origin + "/v1/admin/policies";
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
    rules: [
      ...providerPolicy.definition.rules,
      {
        id: "governance-risk-check",
        when: { op: "gte", field: "features.riskScore", value: 0 },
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
  await send(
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
    snapshots.find((row) => row.assessment_id === acceptedBefore.assessmentId)
      ?.policy_version,
  ).toBe(initial.version);
  expect(
    snapshots.find((row) => row.assessment_id === acceptedAfter.assessmentId)
      ?.policy_version,
  ).toBe(current.version);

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
