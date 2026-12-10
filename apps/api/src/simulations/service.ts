import type { Knex } from "knex";
import {
  AssessmentProblem,
  invalid,
  isIdentifier,
  isRecord,
} from "../assessments/input";
import {
  digest,
  policyDefinition,
  type PolicyDefinition,
} from "../governance/definition";
import { withTenantTransaction } from "../persistence/tenant-context";
import { compareSyntheticPolicies } from "./compare";
import {
  defaultSimulationSeed,
  maxSimulationSeed,
  maxSimulationSize,
} from "./dataset";

type Thresholds = PolicyDefinition["thresholds"];
type SimulationActor = { tenantId: string; subject: string };
type Revision = { version: string; definition: unknown };

function integer(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

export function parseSimulation(body: unknown) {
  if (
    !isRecord(body) ||
    Object.keys(body).some(
      (key) =>
        !["aVersion", "bVersion", "seed", "size", "thresholds"].includes(key),
    )
  )
    throw invalid();

  const {
    aVersion,
    bVersion,
    seed = defaultSimulationSeed,
    size = maxSimulationSize,
    thresholds,
  } = body;
  if (
    !isIdentifier(aVersion) ||
    !isIdentifier(bVersion) ||
    !integer(seed, 0, maxSimulationSeed) ||
    !integer(size, 1, maxSimulationSize)
  )
    throw invalid();
  let override: Thresholds | undefined;
  if (thresholds !== undefined) {
    if (
      !isRecord(thresholds) ||
      Object.keys(thresholds).length !== 2 ||
      !integer(thresholds.review, 1, 99) ||
      !integer(thresholds.decline, thresholds.review + 1, 100)
    )
      throw invalid();
    override = { review: thresholds.review, decline: thresholds.decline };
  }
  return { aVersion, bVersion, seed, size, override };
}

async function useQuota(trx: Knex.Transaction, tenantId: string) {
  const { rowCount } = await trx.raw<{ rowCount: number }>(
    `
    INSERT INTO public.simulation_quota AS quota (tenant_id, window_start, used)
    VALUES (?, date_bin('5 minutes', statement_timestamp(), timestamptz '2000-01-01 00:00:00+00'), 1)
    ON CONFLICT (tenant_id) DO UPDATE
    SET window_start = greatest(quota.window_start, excluded.window_start),
        used = CASE WHEN quota.window_start < excluded.window_start THEN 1 ELSE quota.used + 1 END
    WHERE quota.window_start < excluded.window_start OR quota.used < 20
  `,
    [tenantId],
  );
  if (!rowCount) throw new AssessmentProblem(429, "SIMULATION_QUOTA_EXHAUSTED");
}

export function createSimulations(db: Knex) {
  return {
    options(actor: SimulationActor) {
      return withTenantTransaction(db, actor.tenantId, async (trx) => {
        const revisions = await trx("public.assessment_policy_revision as r")
          .join(
            "public.assessment_policy_active as a",
            "r.tenant_id",
            "a.tenant_id",
          )
          .where("r.tenant_id", actor.tenantId)
          .orderBy([
            { column: "isActive", order: "desc" },
            { column: "r.published_at", order: "desc" },
            "r.version",
          ])
          .limit(100)
          .select<(Revision & { isActive: boolean })[]>(
            "r.version",
            "r.definition",
            trx.raw('r.version = a.version as "isActive"'),
          );
        return {
          activeVersion: revisions.find((row) => row.isActive)?.version ?? null,
          revisions: revisions.map(({ version, definition }) => ({
            version,
            thresholds: policyDefinition(definition).thresholds,
          })),
          defaultSeed: defaultSimulationSeed,
          maxSize: maxSimulationSize,
        };
      });
    },
    async run(
      actor: SimulationActor,
      command: ReturnType<typeof parseSimulation>,
    ) {
      const { a, b } = await withTenantTransaction(
        db,
        actor.tenantId,
        async (trx) => {
          const revisions = await trx<Revision & { tenant_id: string }>(
            "public.assessment_policy_revision",
          )
            .where({ tenant_id: actor.tenantId })
            .whereIn("version", [command.aVersion, command.bVersion])
            .select("version", "definition");
          const originalA = revisions.find(
            (row) => row.version === command.aVersion,
          );
          const originalB = revisions.find(
            (row) => row.version === command.bVersion,
          );
          if (!originalA || !originalB)
            throw new AssessmentProblem(404, "SIMULATION_REVISION_NOT_FOUND");
          const defA = policyDefinition(originalA.definition);
          const defB = policyDefinition(originalB.definition);
          await useQuota(trx, actor.tenantId);
          return {
            a: { version: originalA.version, definition: defA },
            b: {
              version: originalB.version,
              definition: command.override
                ? { ...defB, thresholds: command.override }
                : defB,
            },
          };
        },
      );

      const comparison = compareSyntheticPolicies(a, b, command);
      const result = {
        ...comparison,
        a: {
          ...comparison.a,
          thresholds: a.definition.thresholds,
          digest: digest(a.definition),
        },
        b: {
          ...comparison.b,
          thresholds: b.definition.thresholds,
          digest: digest(b.definition),
        },
      };
      const [run] = await withTenantTransaction(db, actor.tenantId, (trx) =>
        trx("public.simulation_run")
          .insert({
            tenant_id: actor.tenantId,
            actor_subject: actor.subject,
            report: result,
          })
          .returning<{ id: string }[]>("id"),
      );
      if (!run) throw new Error("Simulation report was not persisted");
      return { kind: "SYNTHETIC_SIMULATION", runId: run.id, result };
    },
  };
}

export type Simulations = ReturnType<typeof createSimulations>;
