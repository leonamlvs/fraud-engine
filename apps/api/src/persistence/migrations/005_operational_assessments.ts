import type { Knex } from "knex";
import { demoTenants, initialPolicy } from "../../assessments/policy-v1";

const identity = "tenant_id, session_id, generation, integration_id";
const tenant =
  "tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid";
const scope = `
  ${tenant} AND
  session_id = nullif(current_setting('fraud.session_id', true), '')::uuid AND
  generation = nullif(current_setting('fraud.generation', true), '')::bigint AND
  integration_id = nullif(current_setting('fraud.integration_id', true), '')
`;

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE public.assessment_policy_revision (
      tenant_id uuid NOT NULL REFERENCES public.tenant (id),
      version text NOT NULL CHECK (length(version) BETWEEN 1 AND 128),
      definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
      PRIMARY KEY (tenant_id, version)
    );
    CREATE TABLE public.assessment_policy_active (
      tenant_id uuid PRIMARY KEY,
      version text NOT NULL,
      FOREIGN KEY (tenant_id, version) REFERENCES public.assessment_policy_revision (tenant_id, version)
    );

    CREATE TABLE public.velocity_occurrence (
      tenant_id uuid NOT NULL, session_id uuid NOT NULL, generation bigint NOT NULL, integration_id text NOT NULL,
      assessment_id uuid NOT NULL, subject_hash text NOT NULL CHECK (subject_hash ~ '^[a-f0-9]{64}$'),
      accepted_at timestamptz NOT NULL, accepted_seq bigint NOT NULL CHECK (accepted_seq > 0),
      observed_at timestamptz NOT NULL, CHECK (accepted_at >= observed_at),
      PRIMARY KEY (${identity}, assessment_id),
      UNIQUE (${identity}, subject_hash, accepted_seq),
      FOREIGN KEY (${identity}, assessment_id) REFERENCES public.assessment_acceptance (${identity}, assessment_id)
    );
    CREATE INDEX velocity_subject_window ON public.velocity_occurrence
      (${identity}, subject_hash, accepted_at DESC, accepted_seq DESC);

    CREATE TABLE public.assessment_snapshot (
      tenant_id uuid NOT NULL, session_id uuid NOT NULL, generation bigint NOT NULL, integration_id text NOT NULL,
      assessment_id uuid NOT NULL, policy_version text NOT NULL, pipeline_version text NOT NULL,
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      policy_definition jsonb NOT NULL CHECK (jsonb_typeof(policy_definition) = 'object'),
      orders_last_hour bigint NOT NULL CHECK (orders_last_hour BETWEEN 1 AND 9007199254740991),
      deadline_at timestamptz NOT NULL CHECK (isfinite(deadline_at)),
      traceparent text,
      PRIMARY KEY (${identity}, assessment_id),
      FOREIGN KEY (${identity}, assessment_id) REFERENCES public.velocity_occurrence (${identity}, assessment_id),
      FOREIGN KEY (tenant_id, policy_version) REFERENCES public.assessment_policy_revision (tenant_id, version)
    );
    CREATE INDEX assessment_snapshot_due ON public.assessment_snapshot (${identity}, deadline_at, assessment_id);

    CREATE TABLE public.assessment_result (
      tenant_id uuid NOT NULL, session_id uuid NOT NULL, generation bigint NOT NULL, integration_id text NOT NULL,
      assessment_id uuid NOT NULL, status text NOT NULL, decision text,
      decision_version integer NOT NULL CHECK (decision_version = 1),
      score integer CHECK (score BETWEEN 0 AND 100),
      reason_codes text[] NOT NULL,
      explanation jsonb NOT NULL CHECK (jsonb_typeof(explanation) = 'object'),
      decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (${identity}, assessment_id),
      FOREIGN KEY (${identity}, assessment_id) REFERENCES public.assessment_acceptance (${identity}, assessment_id),
      CHECK (
        (status = 'COMPLETED' AND decision IS NOT NULL AND score IS NOT NULL AND (
          (decision = 'APPROVE' AND reason_codes = ARRAY['RISK_APPROVED']) OR
          (decision = 'DECLINE' AND reason_codes = ARRAY['RISK_DECLINED'])
        )) OR
        (status = 'AWAITING_REVIEW' AND decision IS NOT NULL AND decision = 'REVIEW'
          AND score IS NOT NULL AND reason_codes = ARRAY['MANUAL_REVIEW']) OR
        (status = 'ERROR' AND decision IS NULL AND score IS NULL AND reason_codes = ARRAY['ASSESSMENT_ERROR'])
      )
    );
  `);
  for (const table of [
    "assessment_policy_revision",
    "assessment_policy_active",
    "velocity_occurrence",
    "assessment_snapshot",
    "assessment_result",
  ]) {
    const policy = table.startsWith("assessment_policy");
    await db.raw(`
      ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
      CREATE POLICY scoped_access ON public.${table} TO fraud_engine_app USING (${policy ? tenant : scope});
      REVOKE ALL ON public.${table} FROM PUBLIC, fraud_engine_app;
      GRANT ${policy ? "SELECT" : "SELECT, INSERT"} ON public.${table} TO fraud_engine_app;
    `);
  }
  for (const [label, id] of Object.entries(demoTenants)) {
    await db("public.tenant")
      .insert({ id, name: `Synthetic merchant ${label.toUpperCase()}` })
      .onConflict("id")
      .ignore();
    await db("public.assessment_policy_revision").insert({
      tenant_id: id,
      version: initialPolicy.version,
      definition: initialPolicy.definition,
    });
    await db("public.assessment_policy_active").insert({
      tenant_id: id,
      version: initialPolicy.version,
    });
  }
}

export async function down(): Promise<void> {
  throw new Error(
    "Use a forward migration to preserve assessments and policy history",
  );
}
