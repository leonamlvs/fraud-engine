import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE public.simulation_quota (
      tenant_id uuid PRIMARY KEY REFERENCES public.tenant (id),
      window_start timestamptz NOT NULL,
      used smallint NOT NULL CHECK (used BETWEEN 1 AND 20)
    );
    CREATE TABLE public.simulation_run (
      tenant_id uuid NOT NULL REFERENCES public.tenant (id),
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      actor_subject text NOT NULL,
      report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object'),
      completed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (tenant_id, id)
    );

    ALTER TABLE public.simulation_quota ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.simulation_run ENABLE ROW LEVEL SECURITY;
    CREATE POLICY simulation_tenant_scope ON public.simulation_quota TO fraud_engine_app
      USING (tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid);
    CREATE POLICY simulation_tenant_scope ON public.simulation_run TO fraud_engine_app
      USING (tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid);
    REVOKE ALL ON public.simulation_quota, public.simulation_run FROM PUBLIC, fraud_engine_app;
    GRANT SELECT, INSERT ON public.simulation_quota, public.simulation_run TO fraud_engine_app;
    GRANT UPDATE (window_start, used) ON public.simulation_quota TO fraud_engine_app;
  `);
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve simulation evidence");
}
