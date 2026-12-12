import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import knex, { type Knex } from "knex";
import { afterAll, beforeAll, expect, test } from "vitest";
import { withTenantTransaction } from "../src/persistence/tenant-context";

const tenantA = randomUUID();
const tenantB = randomUUID();
let admin: Knex;
let runtime: Knex;

function requireLocalConnection(connection: string | undefined, name: string) {
  assert(connection, name + " must point to a disposable loopback database");
  const url = new URL(connection);
  assert(["postgres:", "postgresql:"].includes(url.protocol));
  assert(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  return { connection, url };
}

beforeAll(async () => {
  const owner = requireLocalConnection(
    process.env.MIGRATION_DATABASE_URL,
    "MIGRATION_DATABASE_URL",
  );
  const app = requireLocalConnection(
    process.env.TENANT_TEST_DATABASE_URL,
    "TENANT_TEST_DATABASE_URL",
  );
  assert(
    owner.url.host === app.url.host && owner.url.pathname === app.url.pathname,
  );
  assert(
    app.url.username === "fraud_engine_app" &&
      owner.url.username !== app.url.username,
  );
  admin = knex({ client: "pg", connection: owner.connection });
  runtime = knex({
    client: "pg",
    connection: app.connection,
    pool: { min: 0, max: 1 },
  });
  await admin("public.tenant").insert([
    { id: tenantA, name: "Synthetic tenant A" },
    { id: tenantB, name: "Synthetic tenant B" },
  ]);
});

afterAll(async () => {
  try {
    await admin?.("public.tenant").whereIn("id", [tenantA, tenantB]).delete();
  } finally {
    await Promise.all([admin?.destroy(), runtime?.destroy()]);
  }
});

async function backend(db: Knex) {
  const result = await db.raw<{
    rows: { pid: number; scope: string | null }[];
  }>(
    "SELECT pg_backend_pid() AS pid, nullif(current_setting('fraud.tenant_id', true), '') AS scope",
  );
  return result.rows[0];
}

test("malformed tenant IDs are rejected before a tenant transaction begins", async () => {
  await expect(
    withTenantTransaction(runtime, "synthetic-invalid-tenant", async () => {
      throw new Error("Unexpected database work");
    }),
  ).rejects.toThrow("Invalid tenant scope");
  expect((await backend(runtime))?.scope).toBeNull();
});

test("the migrated table enforces RLS for a non-owner runtime login", async () => {
  await expect(
    admin("knex_migrations").where("name", "001_tenant.js"),
  ).resolves.toHaveLength(1);
  const result = await runtime.raw(`
    SELECT session_user AS login, c.relrowsecurity AS rls, c.relowner = r.oid AS owner,
      r.rolsuper AS superuser, r.rolbypassrls AS bypass_rls, r.rolcreaterole AS create_role
    FROM pg_roles AS r
    CROSS JOIN pg_class AS c
    WHERE r.rolname = current_user AND c.oid = 'public.tenant'::regclass
  `);
  expect(result.rows).toEqual([
    {
      login: "fraud_engine_app",
      rls: true,
      owner: false,
      superuser: false,
      bypass_rls: false,
      create_role: false,
    },
  ]);
  expect(
    await admin("public.tenant").whereIn("id", [tenantA, tenantB]),
  ).toHaveLength(2);
});

test("unfiltered reads stay tenant-scoped and a reused connection has no residual scope", async () => {
  const before = await backend(runtime);
  expect(before?.scope).toBeNull();
  expect(await runtime("public.tenant")).toEqual([]);
  await withTenantTransaction(runtime, tenantA, async (trx) => {
    expect(await backend(trx)).toEqual({ pid: before?.pid, scope: tenantA });
    expect(await trx("public.tenant").pluck("id")).toEqual([tenantA]);
    expect(
      await trx("public.tenant").where("id", tenantB).first(),
    ).toBeUndefined();
  });
  await withTenantTransaction(runtime, tenantB, async (trx) => {
    expect(await backend(trx)).toEqual({ pid: before?.pid, scope: tenantB });
    expect(await trx("public.tenant").pluck("id")).toEqual([tenantB]);
  });
  expect(await backend(runtime)).toEqual({ pid: before?.pid, scope: null });
  expect(await runtime("public.tenant")).toEqual([]);
});

test("a rollback clears local tenant scope and rolls back writes on the same connection", async () => {
  await runtime.raw("CREATE TEMP TABLE tenant_rollback_probe (effect text)");
  const before = await backend(runtime);
  const failure = new Error("rollback probe after inserting");
  await expect(
    withTenantTransaction(runtime, tenantA, async (trx) => {
      expect(await backend(trx)).toEqual({ pid: before?.pid, scope: tenantA });
      await trx("pg_temp.tenant_rollback_probe").insert({
        effect: "discarded",
      });
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(await backend(runtime)).toEqual({ pid: before?.pid, scope: null });
  expect(await runtime("pg_temp.tenant_rollback_probe")).toEqual([]);
  expect(await runtime("public.tenant")).toEqual([]);
});

test("the runtime cannot modify tenant registration even within its own scope", async () => {
  await expect(
    withTenantTransaction(runtime, tenantA, async (trx) =>
      trx("public.tenant")
        .where("id", tenantA)
        .update({ name: "Unauthorized change" }),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  expect(
    await admin("public.tenant").where("id", tenantA).pluck("name"),
  ).toEqual(["Synthetic tenant A"]);
});

test("tenant transactions reject the migration connection", async () => {
  let invoked = false;
  await expect(
    withTenantTransaction(admin, tenantA, async () => {
      invoked = true;
    }),
  ).rejects.toThrow(
    "Tenant transactions require the runtime login and active row security",
  );
  expect(invoked).toBe(false);
});
