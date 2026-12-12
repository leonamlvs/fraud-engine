import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import knex from "knex";
import sqlVelocity from "../apps/api/dist/assessments/velocity.js";
import scoped from "../apps/api/dist/persistence/integration-scope.js";
import {
  createVelocityProbe,
  encodeOccurrence,
  identityFor,
  recordCandidate,
} from "./velocity-cache-probe.mjs";

const { recordVelocity } = sqlVelocity;
const { withIntegrationTransaction } = scoped;
const [mode = "--verify", output] = process.argv.slice(2);
assert(mode === "--verify" || (mode === "--benchmark" && output));
function localUrl(name) {
  const url = new URL(process.env[name]);
  assert.equal(url.hostname, "127.0.0.1", name);
  return url.href;
}
const admin = knex({
  client: "pg",
  connection: localUrl("MIGRATION_DATABASE_URL"),
});
const runtime = knex({
  client: "pg",
  connection: localUrl("VELOCITY_RUNTIME_URL"),
  pool: { min: 0, max: 16 },
});
const namespace = randomUUID();
const customer = "synthetic-velocity";
const tenant = "c7ed9a8c-d15e-45cd-9d31-cd539fe17401";
const emptySession = "00000000-0000-0000-0000-000000000000";
const hour = 3_600_000_000;
const exactCut = 3_786_825_600_000_123;
const scope = (name) => ({ tenantId: tenant, integrationId: name, demo: null });
const columns = (name) => ({
  tenant_id: tenant,
  integration_id: name,
  session_id: emptySession,
  generation: 0,
});
const syntheticHash = "0".repeat(64);

async function seed(identity, times) {
  const rows = await admin.raw(
    `
    WITH data AS MATERIALIZED (
      SELECT gen_random_uuid() AS id, ordinality AS seq,
        '1970-01-01T00:00:00Z'::timestamptz + us * interval '1 microsecond' AS accepted_at
      FROM unnest(?::bigint[]) WITH ORDINALITY AS input(us, ordinality)
    ), acceptance AS (
      INSERT INTO public.assessment_acceptance
        (assessment_id, tenant_id, session_id, generation, integration_id, external_order_id,
         request_id, order_version, canonical_hash, expires_at)
      SELECT id, ?, ?, ?, ?, id::text, id::text, 1, ?, clock_timestamp() + interval '1 day'
      FROM data RETURNING assessment_id
    )
    INSERT INTO public.velocity_occurrence
      (tenant_id, session_id, generation, integration_id, subject_hash, assessment_id, accepted_at, accepted_seq, observed_at)
    SELECT ?, ?, ?, ?, ?, id, accepted_at, seq, accepted_at
    FROM data INNER JOIN acceptance ON assessment_id = id
    RETURNING assessment_id, (extract(epoch FROM accepted_at) * 1000000)::bigint::text AS accepted_us,
      accepted_seq::text
  `,
    [times, ...identity.slice(0, 4), syntheticHash, ...identity],
  );
  return rows.rows.sort(
    (left, right) => Number(left.accepted_seq) - Number(right.accepted_seq),
  );
}

async function expected(identity, cutoff) {
  const {
    rows: [row],
  } = await admin.raw(
    `
    SELECT count(*)::integer AS count
    FROM public.velocity_occurrence AS cutoff
    JOIN public.velocity_occurrence AS earlier USING (tenant_id, session_id, generation, integration_id, subject_hash)
    WHERE cutoff.tenant_id = ? AND cutoff.session_id = ? AND cutoff.generation = ? AND cutoff.integration_id = ?
      AND cutoff.subject_hash = ? AND cutoff.assessment_id = ?
      AND earlier.accepted_at > cutoff.accepted_at - interval '1 hour'
      AND (earlier.accepted_at, earlier.accepted_seq) <= (cutoff.accepted_at, cutoff.accepted_seq)
  `,
    [...identity, cutoff.assessment_id],
  );
  assert(row.count > 0);
  return row.count;
}

function accept(integration, proof, cached, store = runtime) {
  return withIntegrationTransaction(
    store,
    scope(integration),
    async (trx, context) => {
      const id = randomUUID();
      await trx("public.assessment_acceptance").insert({
        ...context,
        assessment_id: id,
        external_order_id: id,
        request_id: id,
        order_version: 1,
        canonical_hash: syntheticHash,
        expires_at: trx.raw("clock_timestamp() + interval '1 day'"),
      });
      return cached
        ? recordCandidate(trx, identityFor(context, customer), id, proof)
        : { count: await recordVelocity(trx, context, id, customer) };
    },
  );
}

async function project(probe, identity, rows) {
  for (let offset = 0; offset < rows.length; offset += 100) {
    const replies = await Promise.all(
      rows
        .slice(offset, offset + 100)
        .map((row) => probe.append(identity, row)),
    );
    assert(replies.every((reply) => reply === "applied"));
  }
}

async function verify(probe) {
  const name = "velocity-equivalence";
  const org = columns(name);
  const identity = identityFor(org, customer);
  const checks = [];
  const rows = await seed(identity, [
    exactCut - hour,
    exactCut - hour + 1,
    exactCut,
    exactCut,
    exactCut,
    exactCut,
    exactCut,
  ]);
  assert.equal(Number(rows[1].accepted_us) - Number(rows[0].accepted_us), 1);

  assert.equal(await probe.historical(identity, rows[3]), undefined);
  assert.equal(await probe.append(identity, rows[1]), "gap");
  assert.equal(await probe.append(identity, rows[0]), "applied");
  assert.equal(await probe.append(identity, rows[2]), "gap");
  assert.equal(await probe.historical(identity, rows[2]), undefined);
  assert.equal(await probe.append(identity, rows[0]), "duplicate");
  assert.equal(
    await probe.append(identity, { ...rows[0], assessment_id: randomUUID() }),
    "conflict",
  );
  await project(probe, identity, rows.slice(1));
  checks.push("gap, out-of-order delivery and duplicate replay");

  for (const row of rows)
    assert.equal(
      await probe.historical(identity, row),
      await expected(identity, row),
    );
  assert.equal(await probe.historical(identity, rows[3]), 3);
  checks.push(
    "microsecond boundary, sequence ties and original cutoff after newer work",
  );

  const prefetched = await probe.prefetch(identity, exactCut);
  assert.equal(prefetched.count, 6);
  assert.equal(prefetched.from, exactCut);
  assert.equal(prefetched.until, exactCut + 1);
  assert.equal((await probe.prefetch(identity, exactCut + 1)).count, 5);
  const wrongWindow = await accept(
    name,
    await probe.prefetch(identity, exactCut + 1),
    true,
  );
  assert.equal(wrongWindow.hit, false);
  assert.equal(wrongWindow.count, await expected(identity, wrongWindow));
  assert.equal(await probe.append(identity, wrongWindow), "applied");
  const current = await probe.prefetch(identity, exactCut);

  // Each writer sees the same cached prefix before any of them takes the database lock.
  const concurrent = await Promise.all(
    Array.from({ length: 12 }, () => accept(name, current, true)),
  );
  const ordered = concurrent.sort(
    (left, right) => Number(left.accepted_seq) - Number(right.accepted_seq),
  );
  assert.equal(ordered.filter(({ hit }) => hit).length, 1);
  for (const row of ordered)
    assert.equal(row.count, await expected(identity, row));
  await project(probe, identity, ordered);
  checks.push(
    "one proven hit and eleven SQL fallbacks for concurrent accepts against one head",
  );

  for (const changedScope of [
    { ...org, tenant_id: "c7ed9a8c-d15e-45cd-9d31-cd539fe17402" },
    { ...org, integration_id: "unrelated" },
    { ...org, session_id: randomUUID() },
    { ...org, generation: 1 },
  ]) {
    assert.equal(
      await probe.historical(identityFor(changedScope, customer), rows[3]),
      undefined,
    );
  }
  assert.equal(
    await probe.historical(identityFor(org, "synthetic-another"), rows[3]),
    undefined,
  );
  checks.push(
    "tenant, integration, session, generation and subject namespaces",
  );

  const key = probe.key(identity);
  assert.equal(await probe.client.zRem(key, encodeOccurrence(rows[1])), 1);
  assert.equal(await probe.prefetch(identity), undefined);
  assert.equal(await probe.historical(identity, rows[3]), undefined);
  assert.equal(await probe.append(identity, rows[1]), "incomplete");
  const afterPartialLoss = await accept(
    name,
    await probe.prefetch(identity),
    true,
  );
  assert.equal(afterPartialLoss.hit, false);
  assert.equal(
    afterPartialLoss.count,
    await expected(identity, afterPartialLoss),
  );
  await probe.client.del(key);
  assert.equal(await probe.append(identity, afterPartialLoss), "gap");
  const afterEviction = await accept(
    name,
    await probe.prefetch(identity),
    true,
  );
  assert.equal(afterEviction.hit, false);
  assert.equal(afterEviction.count, await expected(identity, afterEviction));
  checks.push("partial and full Redis eviction");

  const disconnected = await createVelocityProbe(
    localUrl("VELOCITY_REDIS_URL"),
    namespace,
  );
  try {
    const id = await disconnected.client.sendCommand(["CLIENT", "ID"]);
    assert.equal(
      await probe.client.sendCommand(["CLIENT", "KILL", "ID", String(id)]),
      1,
    );
    for (let retry = 0; disconnected.client.isReady && retry < 20; retry++)
      await wait(25);
    assert.equal(disconnected.client.isReady, false);
    const withoutRedis = await accept(
      name,
      await disconnected.prefetch(identity),
      true,
    );
    assert.equal(withoutRedis.hit, false);
    assert.equal(withoutRedis.count, await expected(identity, withoutRedis));
    const disconnectedDb = knex({
      client: "pg",
      connection: localUrl("VELOCITY_RUNTIME_URL"),
    });
    await disconnectedDb.destroy();
    await assert.rejects(
      accept(name, await disconnected.prefetch(identity), true, disconnectedDb),
    );
  } finally {
    disconnected.close();
  }
  checks.push(
    "Redis unavailable uses PostgreSQL, both unavailable fail the operation",
  );

  return {
    checks,
    concurrent: { completed: ordered.length, hits: 1, sqlFallback: 11 },
    historicalCutoffCount: 3,
  };
}

function percentiles(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return Object.fromEntries(
    [50, 95, 99].map((p) => [
      "p" + p,
      Number(sorted[Math.ceil((sorted.length * p) / 100) - 1].toFixed(4)),
    ]),
  );
}

async function benchmark(probe) {
  const runs = [];
  const warmup = 20;
  const samplesPerArm = 160;
  for (const size of [16, 6000]) {
    for (let repetition = 1; repetition <= 3; repetition++) {
      const arms = repetition % 2 ? ["sql", "redis"] : ["redis", "sql"];
      const start = Date.now() * 1000 - 30 * 60_000_000;
      const times = Array.from(
        { length: size },
        (_, index) => start + index * 100_000,
      );
      for (const arm of arms) {
        const name = "velocity-" + size + "-" + repetition + "-" + arm;
        const identity = identityFor(columns(name), customer);
        const seedRows = await seed(identity, times);
        const cached = arm === "redis";
        let seedMs = null;
        if (cached) {
          const started = performance.now();
          await project(probe, identity, seedRows);
          seedMs = performance.now() - started;
        }
        const samples = [];
        const projections = [];
        let hits = 0;
        for (let index = 0; index < warmup + samplesPerArm; index++) {
          const started = performance.now();
          const proof = cached ? await probe.prefetch(identity) : undefined;
          const row = await accept(name, proof, cached);
          const commit = performance.now();
          assert.equal(row.count, size + index + 1);
          if (cached)
            assert.equal(await probe.append(identity, row), "applied");
          const done = performance.now();
          if (index < warmup) continue;
          hits += Number(row.hit ?? false);
          samples.push({ commitMs: commit - started, totalMs: done - started });
          if (cached) projections.push(done - commit);
        }
        runs.push({
          size,
          arm,
          repetition,
          hits,
          seedMs,
          samples,
          projections,
          commitMs: percentiles(samples.map(({ commitMs }) => commitMs)),
          totalMs: percentiles(samples.map(({ totalMs }) => totalMs)),
          projectionMs: percentiles(projections),
          redisKeyBytes: cached
            ? Number(
                await probe.client.sendCommand([
                  "MEMORY",
                  "USAGE",
                  probe.key(identity),
                ]),
              )
            : null,
        });
      }
    }
  }
  return { warmupPerArm: warmup, samplesPerArm, runs };
}

let probe;
try {
  probe = await createVelocityProbe(localUrl("VELOCITY_REDIS_URL"), namespace);
  const verification = await verify(probe);
  console.log(JSON.stringify(verification));
  if (mode === "--benchmark") {
    const measurements = await benchmark(probe);
    const environment = {
      node: process.version,
      postgres: (await admin.raw("SHOW server_version")).rows[0].server_version,
      redis: (await probe.client.info("server"))
        .match(/^redis_version:(.+)$/m)?.[1]
        .trim(),
    };
    await writeFile(
      output,
      JSON.stringify({ environment, verification, ...measurements }, null, 2) +
        "\n",
      { flag: "wx" },
    );
    for (const { samples, projections, ...result } of measurements.runs)
      console.log(JSON.stringify(result));
  }
} finally {
  probe?.close();
  await Promise.all([admin.destroy(), runtime.destroy()]);
}
