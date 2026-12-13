import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import knex, { type Knex } from "knex";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  DemoGenerationUnavailable,
  withReadyDemoGeneration,
} from "../src/persistence/demo-session";
import { withTenantTransaction } from "../src/persistence/tenant-context";

const tenantA = randomUUID();
const tenantB = randomUUID();
const runtimeName = "demo-generation-" + randomUUID();
const probeTable = "demo_effect_" + randomUUID().replaceAll("-", "");
let admin: Knex;
let runtime: Knex;
let probeCreated = false;

beforeAll(async () => {
  const owner = new URL(process.env.MIGRATION_DATABASE_URL ?? "");
  const app = new URL(process.env.TENANT_TEST_DATABASE_URL ?? "");
  assert(["postgres:", "postgresql:"].includes(app.protocol));
  assert(["postgres:", "postgresql:"].includes(owner.protocol));
  assert(["127.0.0.1", "localhost", "[::1]"].includes(app.hostname));
  assert(owner.host === app.host && owner.pathname === app.pathname);
  assert(
    app.username === "fraud_engine_app" && owner.username !== app.username,
  );

  admin = knex({ client: "pg", connection: owner.href });
  runtime = knex({
    client: "pg",
    connection: { connectionString: app.href, application_name: runtimeName },
  });
  await admin("public.tenant").insert([
    { id: tenantA, name: "Synthetic tenant A" },
    { id: tenantB, name: "Synthetic tenant B" },
  ]);
  await admin.schema.withSchema("public").createTable(probeTable, (table) => {
    table.uuid("tenant_id").notNullable();
    table.uuid("session_id").notNullable();
    table.text("effect").notNullable();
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
      await admin("public.demo_session_local")
        .whereIn("tenant_id", [tenantA, tenantB])
        .delete();
      await admin("public.tenant").whereIn("id", [tenantA, tenantB]).delete();
    }
  } finally {
    await Promise.all([admin?.destroy(), runtime?.destroy()]);
  }
});

async function register(
  tenantId: string,
  {
    sessionId = randomUUID(),
    generation = 1,
    state = "READY",
    expired = false,
  } = {},
) {
  await admin("public.demo_session_local").insert({
    tenant_id: tenantId,
    session_id: sessionId,
    current_generation: generation,
    state,
    seed_version: "test-v1",
    expires_at: admin.raw(
      expired
        ? "clock_timestamp() - interval '1 minute'"
        : "clock_timestamp() + interval '5 minutes'",
    ),
  });
  return { tenantId, sessionId, generation };
}

function record(
  transaction: Knex.Transaction,
  scope: { tenantId: string; sessionId: string },
  effect: string,
) {
  return transaction(probeTable).withSchema("public").insert({
    tenant_id: scope.tenantId,
    session_id: scope.sessionId,
    effect,
  });
}

test("the runtime can check its session but cannot read or change the control table", async () => {
  const scope = await register(tenantA);
  await expect(
    admin("knex_migrations").where("name", "002_demo_session_local.js"),
  ).resolves.toHaveLength(1);
  const work = vi.fn(async () => "ok");
  await expect(withReadyDemoGeneration(runtime, scope, work)).resolves.toBe(
    "ok",
  );
  await expect(withReadyDemoGeneration(admin, scope, work)).rejects.toThrow(
    "Tenant transactions require the runtime login",
  );
  expect(work).toHaveBeenCalledOnce();
  await expect(
    withTenantTransaction(runtime, tenantA, (trx) =>
      trx("public.demo_session_local").select(),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    withTenantTransaction(runtime, tenantA, (trx) =>
      trx("public.demo_session_local").update({ current_generation: 2 }),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  const { rows } = await runtime.raw(
    "SELECT public.lock_ready_demo_generation(?, ?, ?) AS ready",
    [scope.tenantId, scope.sessionId, scope.generation],
  );
  expect(rows).toEqual([{ ready: false }]);
  const roleSwitch = await admin.transaction(async (trx) => {
    await trx.raw("SET LOCAL ROLE fraud_engine_app");
    await trx.raw("SELECT set_config('fraud.tenant_id', ?, true)", [
      scope.tenantId,
    ]);
    const result = await trx.raw(
      "SELECT public.lock_ready_demo_generation(?, ?, ?) AS ready",
      [scope.tenantId, scope.sessionId, scope.generation],
    );
    return result.rows;
  });
  expect(roleSwitch).toEqual([{ ready: false }]);
});

test("session identity and generation cannot regress in the administration transaction", async () => {
  const scope = await register(tenantA, { generation: 2 });
  const session = () =>
    admin("public.demo_session_local").where({
      tenant_id: tenantA,
      session_id: scope.sessionId,
    });
  for (const update of [
    { current_generation: 1 },
    { session_id: randomUUID() },
    { tenant_id: tenantB },
    { expires_at: "infinity" },
  ]) {
    await expect(session().update(update)).rejects.toMatchObject({
      code: "23514",
    });
  }
  expect(await session().first("current_generation")).toEqual({
    current_generation: "2",
  });
});

test("same session IDs across tenants stay independent and unavailable sessions produce no effects", async () => {
  const a = await register(tenantA);
  const b = await register(tenantB, { sessionId: a.sessionId, generation: 2 });
  const expired = await register(tenantB, { expired: true });
  const resetting = await register(tenantA, { state: "RESETTING" });
  const denied = vi.fn(async () => {});
  for (const scope of [
    { ...a, tenantId: tenantB },
    { ...b, tenantId: tenantA },
    { ...a, sessionId: randomUUID() },
    expired,
    resetting,
  ]) {
    await expect(
      withReadyDemoGeneration(runtime, scope, denied),
    ).rejects.toBeInstanceOf(DemoGenerationUnavailable);
  }
  expect(denied).not.toHaveBeenCalled();
  const { rows } = await withTenantTransaction(runtime, tenantB, (trx) =>
    trx.raw("SELECT public.lock_ready_demo_generation(?, ?, ?) AS ready", [
      a.tenantId,
      a.sessionId,
      a.generation,
    ]),
  );
  expect(rows).toEqual([{ ready: false }]);
  for (const scope of [a, b]) {
    await withReadyDemoGeneration(runtime, scope, async (trx) => {
      await record(trx, scope, "valid");
    });
  }
  expect(
    await admin(probeTable).where("session_id", a.sessionId).pluck("tenant_id"),
  ).toEqual(expect.arrayContaining([tenantA, tenantB]));
});

test("coordinated expiry is restricted to the authorized tenant and owner", async () => {
  const a = await register(tenantA);
  const b = await register(tenantB, { sessionId: a.sessionId });
  const command =
    "SELECT public.expire_coordinated_demo_session(?, ?, ?) AS status";
  const owner = "a".repeat(64);
  const sessions = () =>
    admin("public.demo_session_local").where("session_id", a.sessionId);
  await sessions().update({ coordinator_hash: owner });
  const expire = async (context: string, target: string, principal = owner) =>
    (
      await withTenantTransaction(runtime, context, (trx) =>
        trx.raw(command, [target, a.sessionId, principal]),
      )
    ).rows[0].status;

  expect(await expire(tenantB, tenantA)).toBe(403);
  expect(await expire(tenantA, tenantA, "b".repeat(64))).toBe(404);
  expect(
    (await runtime.raw(command, [tenantA, a.sessionId, owner])).rows,
  ).toEqual([{ status: 403 }]);
  expect(await sessions().pluck("state")).toEqual(["READY", "READY"]);
  expect(await expire(tenantA, tenantA)).toBe(200);
  expect(await expire(tenantA, tenantA)).toBe(200);
  await expect(
    withReadyDemoGeneration(runtime, a, async () => true),
  ).rejects.toBeInstanceOf(DemoGenerationUnavailable);
  await expect(
    withReadyDemoGeneration(runtime, b, async () => true),
  ).resolves.toBe(true);
  expect(
    await sessions()
      .where("tenant_id", tenantA)
      .first("state", "current_generation"),
  ).toEqual({
    state: "EXPIRED",
    current_generation: "1",
  });
});

test("retention drains a bounded tenant batch and preserves the other tenant's shared quota", async () => {
  const a = await register(tenantA, { state: "EXPIRED" });
  const b = await register(tenantB, { sessionId: a.sessionId });
  const scope = { session_id: a.sessionId };
  const inbox = (tenant: string) =>
    admin("public.inbox").where({ ...scope, tenant_id: tenant });
  const usage = () => admin("public.demo_assessment_usage").where(scope);
  const sessions = (tenant: string) =>
    admin("public.demo_session_local").where({ ...scope, tenant_id: tenant });
  const collect = () =>
    runtime.raw("SELECT public.purge_coordinated_demo_batch()");
  try {
    for (const tenant of [tenantA, tenantB])
      await admin.raw(
        `
        INSERT INTO public.inbox (tenant_id, session_id, generation, integration_id, consumer_id, message_id, canonical_hash)
        SELECT ?, ?, 1, 'test-retention', 'test-retention', gen_random_uuid(), repeat('a', 64)
        FROM generate_series(1, 130)`,
        [tenant, a.sessionId],
      );
    await usage().insert({ ...scope, generation: 0, accepted: 12 });
    await sessions(tenantA).update({
      coordinator_hash: "a".repeat(64),
      expires_at: admin.raw("statement_timestamp() - interval '25 hours'"),
      expired_at: admin.raw("statement_timestamp() - interval '23 hours'"),
    });
    await collect();
    expect(await inbox(tenantA).pluck("message_id")).toHaveLength(130);
    await sessions(tenantA).update({
      expired_at: admin.raw("statement_timestamp() - interval '25 hours'"),
    });
    await collect();
    expect(await inbox(tenantA).pluck("message_id")).toHaveLength(2);
    expect(await sessions(tenantA).first("session_id")).toBeDefined();
    await collect();
    expect(await sessions(tenantA).first("session_id")).toBeUndefined();
    expect(await inbox(tenantA).pluck("message_id")).toHaveLength(0);
    expect(await inbox(tenantB).pluck("message_id")).toHaveLength(130);
    expect(await usage().pluck("accepted")).toEqual(["12"]);
    await expect(
      withReadyDemoGeneration(runtime, b, async () => true),
    ).resolves.toBe(true);

    await sessions(tenantB).update({
      state: "EXPIRED",
      coordinator_hash: "b".repeat(64),
      expires_at: admin.raw("statement_timestamp() - interval '25 hours'"),
    });
    await collect();
    await collect();
    expect(await sessions(tenantB).first("session_id")).toBeUndefined();
    expect(await usage().pluck("accepted")).toEqual([]);
  } finally {
    await admin("public.inbox").where(scope).delete();
    await usage().delete();
  }
});

test("a request waiting behind a fence cannot write after the generation advances", async () => {
  const scope = await register(tenantA);
  const independent = await register(tenantB, { sessionId: scope.sessionId });
  const staleWork = vi.fn(async (trx: Knex.Transaction) => {
    await record(trx, scope, "stale");
  });
  let stale: Promise<unknown> | undefined;
  await admin.transaction(async (reset) => {
    await reset("public.demo_session_local")
      .where({ tenant_id: tenantA, session_id: scope.sessionId })
      .update({ current_generation: 2 });
    stale = withReadyDemoGeneration(runtime, scope, staleWork).catch(
      (error: unknown) => error,
    );
    await vi.waitFor(
      async () => {
        await reset.raw("SELECT pg_stat_clear_snapshot()");
        const { rows } = await reset.raw(
          `
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE application_name = ?
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        ) AS waiting
      `,
          [runtimeName],
        );
        expect(rows[0]?.waiting).toBe(true);
      },
      { timeout: 2000, interval: 20 },
    );
    await withReadyDemoGeneration(runtime, independent, async (trx) => {
      await record(trx, independent, "independent");
    });
  });
  await expect(stale).resolves.toBeInstanceOf(DemoGenerationUnavailable);
  expect(staleWork).not.toHaveBeenCalled();
  await withReadyDemoGeneration(
    runtime,
    { ...scope, generation: 2 },
    async (trx) => {
      await record(trx, scope, "current");
    },
  );
  expect(
    await admin(probeTable)
      .where("session_id", scope.sessionId)
      .orderBy("effect")
      .pluck("effect"),
  ).toEqual(["current", "independent"]);
});

test("expiry while the transaction holds the lock rolls back the business write", async () => {
  const scope = await register(tenantA);
  const [updated] = await admin("public.demo_session_local")
    .where({ tenant_id: tenantA, session_id: scope.sessionId })
    .update({
      expires_at: admin.raw("clock_timestamp() + interval '1 second'"),
    })
    .returning("expires_at");
  const work = vi.fn(async (trx: Knex.Transaction) => {
    await record(trx, scope, "expired");
    await trx.raw("SELECT pg_sleep_until(?::timestamptz)", [
      updated.expires_at,
    ]);
  });
  await expect(
    withReadyDemoGeneration(runtime, scope, work),
  ).rejects.toBeInstanceOf(DemoGenerationUnavailable);
  expect(work).toHaveBeenCalledOnce();
  expect(await admin(probeTable).where("session_id", scope.sessionId)).toEqual(
    [],
  );
});
