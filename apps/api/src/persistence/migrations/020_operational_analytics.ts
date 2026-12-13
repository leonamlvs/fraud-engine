import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE INDEX assessment_acceptance_operations_period
    ON public.assessment_acceptance (tenant_id, integration_id, accepted_at)
    WHERE generation = 0;
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.raw("DROP INDEX public.assessment_acceptance_operations_period");
}
