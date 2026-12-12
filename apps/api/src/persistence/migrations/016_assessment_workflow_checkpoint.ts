import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE public.assessment_workflow_checkpoint (
      tenant_id uuid NOT NULL, session_id uuid NOT NULL, generation bigint NOT NULL, integration_id text NOT NULL,
      assessment_id uuid NOT NULL,
      node_id text NOT NULL CHECK (node_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
      attempt smallint NOT NULL CHECK (attempt BETWEEN 1 AND 3),
      fence uuid NOT NULL,
      reusable boolean NOT NULL,
      ancestors text[] NOT NULL CHECK (cardinality(ancestors) <= 63),
      output jsonb NOT NULL CHECK (jsonb_typeof(output) = 'object'),
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (tenant_id, session_id, generation, integration_id, assessment_id, node_id, attempt),
      FOREIGN KEY (tenant_id, session_id, generation, integration_id, assessment_id)
        REFERENCES public.assessment_snapshot (tenant_id, session_id, generation, integration_id, assessment_id)
    );
    ALTER TABLE public.assessment_workflow_checkpoint ENABLE ROW LEVEL SECURITY;
    CREATE POLICY workflow_checkpoint_scope ON public.assessment_workflow_checkpoint TO fraud_engine_app USING (
      tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid AND
      session_id = nullif(current_setting('fraud.session_id', true), '')::uuid AND
      generation = nullif(current_setting('fraud.generation', true), '')::bigint AND
      integration_id = nullif(current_setting('fraud.integration_id', true), '')
    );
    REVOKE ALL ON public.assessment_workflow_checkpoint FROM PUBLIC, fraud_engine_app;
    GRANT SELECT, INSERT ON public.assessment_workflow_checkpoint TO fraud_engine_app;
  `);
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve workflow checkpoints");
}
