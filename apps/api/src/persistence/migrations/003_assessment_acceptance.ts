import type { Knex } from "knex";

const identity = "tenant_id, session_id, generation, integration_id";
const identifier = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$";
const authorizedScope = `
  tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid AND
  session_id = nullif(current_setting('fraud.session_id', true), '')::uuid AND
  generation = nullif(current_setting('fraud.generation', true), '')::bigint AND
  integration_id = nullif(current_setting('fraud.integration_id', true), '')
`;

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE public.assessment_acceptance (
      assessment_id uuid PRIMARY KEY,
      tenant_id uuid NOT NULL REFERENCES public.tenant (id),
      session_id uuid NOT NULL,
      generation bigint NOT NULL,
      integration_id text NOT NULL CHECK (integration_id ~ '${identifier}'),
      external_order_id text NOT NULL CHECK (external_order_id ~ '${identifier}'),
      order_version bigint NOT NULL CHECK (order_version BETWEEN 1 AND 9007199254740991),
      request_id text NOT NULL CHECK (request_id ~ '${identifier}'),
      canonical_hash text NOT NULL CHECK (canonical_hash ~ '^[0-9a-f]{64}$'),
      accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      expires_at timestamptz NOT NULL CHECK (isfinite(expires_at) AND expires_at > accepted_at),
      CHECK (
        (session_id = '00000000-0000-0000-0000-000000000000' AND generation = 0) OR
        (session_id <> '00000000-0000-0000-0000-000000000000' AND generation BETWEEN 1 AND 9007199254740991)
      ),
      UNIQUE (${identity}, external_order_id, order_version),
      UNIQUE (${identity}, assessment_id)
    );

    CREATE TABLE public.idempotency_record (
      tenant_id uuid NOT NULL,
      session_id uuid NOT NULL,
      generation bigint NOT NULL,
      integration_id text NOT NULL,
      operation text NOT NULL CHECK (operation = 'assessment.create'),
      key text NOT NULL CHECK (key ~ '${identifier}'),
      assessment_id uuid NOT NULL,
      PRIMARY KEY (${identity}, operation, key),
      FOREIGN KEY (${identity}, assessment_id)
        REFERENCES public.assessment_acceptance (${identity}, assessment_id)
    );

    ALTER TABLE public.assessment_acceptance ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.idempotency_record ENABLE ROW LEVEL SECURITY;

    CREATE POLICY assessment_acceptance_scope ON public.assessment_acceptance
      TO fraud_engine_app USING (${authorizedScope});
    CREATE POLICY assessment_key_scope ON public.idempotency_record
      TO fraud_engine_app USING (${authorizedScope});

    REVOKE ALL ON public.assessment_acceptance, public.idempotency_record
      FROM PUBLIC, fraud_engine_app;
    GRANT SELECT, INSERT ON public.assessment_acceptance, public.idempotency_record
      TO fraud_engine_app;
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.schema.withSchema("public").dropTable("idempotency_record");
  await db.schema.withSchema("public").dropTable("assessment_acceptance");
}
