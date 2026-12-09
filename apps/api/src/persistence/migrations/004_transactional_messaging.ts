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
    CREATE TABLE public.outbox (
      message_id uuid PRIMARY KEY,
      tenant_id uuid NOT NULL,
      session_id uuid NOT NULL,
      generation bigint NOT NULL,
      integration_id text NOT NULL,
      assessment_id uuid NOT NULL,
      type text NOT NULL CHECK (type ~ '${identifier}'),
      schema_version integer NOT NULL CHECK (schema_version > 0),
      aggregate_version bigint NOT NULL CHECK (aggregate_version BETWEEN 1 AND 9007199254740991),
      correlation_id text NOT NULL CHECK (correlation_id ~ '${identifier}'),
      causation_id uuid,
      traceparent text,
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (${identity}, message_id),
      FOREIGN KEY (${identity}, assessment_id)
        REFERENCES public.assessment_acceptance (${identity}, assessment_id)
    );

    CREATE TABLE public.outbox_delivery (
      message_id uuid NOT NULL,
      tenant_id uuid NOT NULL,
      session_id uuid NOT NULL,
      generation bigint NOT NULL,
      integration_id text NOT NULL,
      destination text NOT NULL CHECK (destination ~ '${identifier}'),
      status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CONFIRMED')),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      confirmed_at timestamptz,
      CHECK ((status = 'CONFIRMED') = (confirmed_at IS NOT NULL)),
      PRIMARY KEY (message_id, destination),
      FOREIGN KEY (${identity}, message_id)
        REFERENCES public.outbox (${identity}, message_id)
    );

    CREATE INDEX outbox_delivery_pending
      ON public.outbox_delivery (destination, available_at, message_id) WHERE status = 'PENDING';

    CREATE TABLE public.inbox (
      tenant_id uuid NOT NULL REFERENCES public.tenant (id),
      session_id uuid NOT NULL,
      generation bigint NOT NULL,
      integration_id text NOT NULL CHECK (integration_id ~ '${identifier}'),
      consumer_id text NOT NULL CHECK (consumer_id ~ '${identifier}'),
      message_id uuid NOT NULL,
      canonical_hash text NOT NULL CHECK (canonical_hash ~ '^[0-9a-f]{64}$'),
      processed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CHECK (
        (session_id = '00000000-0000-0000-0000-000000000000' AND generation = 0) OR
        (session_id <> '00000000-0000-0000-0000-000000000000' AND generation BETWEEN 1 AND 9007199254740991)
      ),
      PRIMARY KEY (${identity}, consumer_id, message_id)
    );

    ALTER TABLE public.outbox ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.outbox_delivery ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.inbox ENABLE ROW LEVEL SECURITY;

    CREATE POLICY outbox_scope ON public.outbox
      TO fraud_engine_app USING (${authorizedScope});
    CREATE POLICY outbox_delivery_scope ON public.outbox_delivery
      TO fraud_engine_app USING (${authorizedScope});
    CREATE POLICY inbox_scope ON public.inbox
      TO fraud_engine_app USING (${authorizedScope});

    REVOKE ALL ON public.outbox, public.outbox_delivery, public.inbox
      FROM PUBLIC, fraud_engine_app;
    GRANT SELECT, INSERT ON public.outbox, public.outbox_delivery, public.inbox
      TO fraud_engine_app;
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.schema.withSchema("public").dropTable("inbox");
  await db.schema.withSchema("public").dropTable("outbox_delivery");
  await db.schema.withSchema("public").dropTable("outbox");
}
