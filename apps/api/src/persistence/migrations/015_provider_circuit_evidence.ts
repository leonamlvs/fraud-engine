import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE public.assessment_provider_attempt
      DROP CONSTRAINT assessment_provider_attempt_cost_units_check,
      ADD COLUMN circuit_open boolean NOT NULL DEFAULT false,
      ADD CONSTRAINT provider_attempt_circuit_open_check
        CHECK (NOT circuit_open OR (status = 'UNAVAILABLE' AND elapsed_ms = 0)),
      ADD CONSTRAINT assessment_provider_attempt_cost_units_check
        CHECK (cost_units = CASE WHEN circuit_open THEN 0 ELSE 1 END);
  `);
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve provider evidence");
}
