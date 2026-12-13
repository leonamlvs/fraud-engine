import type { Knex } from "knex";
import { providerPolicy } from "../../assessments/policy-v2";
import { governanceFixtureTenant } from "../../demo/governance-fixture";

export async function up(db: Knex): Promise<void> {
  await db("public.tenant").insert({
    id: governanceFixtureTenant,
    name: "Synthetic policy governance fixture",
  });
  const revision = {
    tenant_id: governanceFixtureTenant,
    version: providerPolicy.version,
  };
  await db("public.assessment_policy_revision").insert({
    ...revision,
    definition: providerPolicy.definition,
  });
  await db("public.assessment_policy_active").insert(revision);
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve policy history");
}
