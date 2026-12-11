import type { Knex } from "knex";

const scope = "tenant_id, session_id, generation, integration_id";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE INDEX feedback_initial_decision ON public.outbox (${scope}, assessment_id, aggregate_version)
      WHERE type = 'risk.decision.v1';
    CREATE TABLE public.feedback_source (
      tenant_id uuid NOT NULL, session_id uuid NOT NULL, generation bigint NOT NULL, integration_id text NOT NULL,
      external_id uuid NOT NULL,
      assessment_id uuid NOT NULL,
      payment_ref text,
      kind text NOT NULL CHECK (kind IN ('DISPUTE','OUTCOME')),
      PRIMARY KEY (${scope}, external_id),
      FOREIGN KEY (${scope}, assessment_id) REFERENCES public.assessment_acceptance (${scope}, assessment_id)
    );
    CREATE INDEX feedback_by_assessment ON public.feedback_source (${scope}, assessment_id);
    CREATE TABLE public.feedback_revision (
      tenant_id uuid NOT NULL, session_id uuid NOT NULL, generation bigint NOT NULL, integration_id text NOT NULL,
      external_id uuid NOT NULL,
      revision integer NOT NULL CHECK (revision > 0),
      observed_at timestamptz NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
      canonical_hash text NOT NULL CHECK (canonical_hash ~ '^[0-9a-f]{64}$'),
      PRIMARY KEY (${scope}, external_id, revision),
      FOREIGN KEY (${scope}, external_id) REFERENCES public.feedback_source (${scope}, external_id)
    );
    CREATE TABLE public.feedback_request (
      tenant_id uuid NOT NULL, session_id uuid NOT NULL, generation bigint NOT NULL, integration_id text NOT NULL,
      idempotency_key text NOT NULL,
      canonical_hash text NOT NULL CHECK (canonical_hash ~ '^[0-9a-f]{64}$'),
      PRIMARY KEY (${scope}, idempotency_key)
    );
  `);
  for (const table of [
    "feedback_source",
    "feedback_revision",
    "feedback_request",
  ]) {
    await db.raw(`
      ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
      CREATE POLICY feedback_scope ON public.${table} TO fraud_engine_app USING (
        tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid
        AND session_id = nullif(current_setting('fraud.session_id', true), '')::uuid
        AND generation = nullif(current_setting('fraud.generation', true), '')::bigint
        AND integration_id = nullif(current_setting('fraud.integration_id', true), '')
      );
      REVOKE ALL ON public.${table} FROM PUBLIC, fraud_engine_app;
      GRANT SELECT, INSERT ON public.${table} TO fraud_engine_app;
    `);
  }
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve recorded feedback");
}
