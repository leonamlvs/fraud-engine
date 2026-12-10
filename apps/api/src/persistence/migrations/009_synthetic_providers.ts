import type { Knex } from "knex";
import { demoTenants, initialPolicy } from "../../assessments/policy-v1";
import { providerPolicy } from "../../assessments/policy-v2";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE public.assessment_snapshot
      ADD COLUMN provider_concurrency smallint NOT NULL DEFAULT 2 CHECK (provider_concurrency IN (1, 2, 4));

    CREATE TABLE public.assessment_provider_attempt (
      tenant_id uuid NOT NULL, session_id uuid NOT NULL, generation bigint NOT NULL, integration_id text NOT NULL,
      assessment_id uuid NOT NULL, attempt smallint NOT NULL CHECK (attempt BETWEEN 1 AND 3),
      provider text NOT NULL CHECK (provider IN ('device','bureau','risk')),
      provider_version text NOT NULL,
      status text NOT NULL CHECK (status IN ('OK','MISSING','INVALID','TIMEOUT','UNAVAILABLE','RATE_LIMITED')),
      score smallint CHECK (score BETWEEN 0 AND 100),
      elapsed_ms integer NOT NULL CHECK (elapsed_ms >= 0),
      retry_after_ms integer CHECK (retry_after_ms >= 0),
      cost_units smallint NOT NULL DEFAULT 1 CHECK (cost_units = 1),
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CHECK ((status = 'OK') = (score IS NOT NULL)),
      CHECK ((status = 'RATE_LIMITED') = (retry_after_ms IS NOT NULL)),
      PRIMARY KEY (tenant_id, session_id, generation, integration_id, assessment_id, attempt, provider),
      FOREIGN KEY (tenant_id, session_id, generation, integration_id, assessment_id)
        REFERENCES public.assessment_snapshot (tenant_id, session_id, generation, integration_id, assessment_id)
    );

    ALTER TABLE public.assessment_provider_attempt ENABLE ROW LEVEL SECURITY;
    CREATE POLICY provider_attempt_scope ON public.assessment_provider_attempt TO fraud_engine_app USING (
      tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid AND
      session_id = nullif(current_setting('fraud.session_id', true), '')::uuid AND
      generation = nullif(current_setting('fraud.generation', true), '')::bigint AND
      integration_id = nullif(current_setting('fraud.integration_id', true), '')
    );
    REVOKE ALL ON public.assessment_provider_attempt FROM PUBLIC, fraud_engine_app;
    GRANT SELECT, INSERT ON public.assessment_provider_attempt TO fraud_engine_app;
  `);

  for (const tenantId of Object.values(demoTenants)) {
    const unchanged = await db("public.assessment_policy_revision")
      .where({ tenant_id: tenantId, version: initialPolicy.version })
      .whereRaw("definition = ?::jsonb", [
        JSON.stringify(initialPolicy.definition),
      ])
      .first("version");
    if (!unchanged) continue;
    await db("public.assessment_policy_revision").insert({
      tenant_id: tenantId,
      version: providerPolicy.version,
      definition: providerPolicy.definition,
    });
    await db("public.assessment_policy_active")
      .where({ tenant_id: tenantId, version: initialPolicy.version })
      .update({ version: providerPolicy.version });
  }
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve provider evidence");
}
