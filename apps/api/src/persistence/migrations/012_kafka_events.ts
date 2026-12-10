import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`

    DO $role$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fraud_engine_kafka') THEN
        CREATE ROLE fraud_engine_kafka NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      END IF;
    END
    $role$;

    CREATE TABLE public.kafka_stream_counter (
      tenant_id uuid NOT NULL, integration_id text NOT NULL,
      session_id uuid NOT NULL,
      generation bigint NOT NULL,
      stream_id text NOT NULL CHECK (stream_id IN ('fe.assessments')),
      assessment_id uuid NOT NULL,
      last_sequence bigint NOT NULL CHECK (last_sequence BETWEEN 1 AND 9007199254740991),
      PRIMARY KEY (tenant_id, integration_id, session_id, generation, stream_id, assessment_id)
    );

    ALTER TABLE public.outbox
      ADD COLUMN stream_id text CHECK (stream_id IN ('fe.assessments')),
      ADD COLUMN stream_sequence bigint CHECK (stream_sequence BETWEEN 1 AND 9007199254740991),
      ADD CHECK ((stream_id IS NULL) = (stream_sequence IS NULL));
    CREATE UNIQUE INDEX kafka_outbox_stream_sequence ON public.outbox (tenant_id, integration_id, session_id, generation, stream_id, assessment_id, stream_sequence)
      WHERE stream_id IS NOT NULL;

    CREATE FUNCTION public.allocate_kafka_sequence() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog AS $sequence$
    BEGIN
      IF NEW.stream_id IS NOT NULL THEN
        INSERT INTO public.kafka_stream_counter AS counter (tenant_id, integration_id, session_id, generation, stream_id, assessment_id, last_sequence)
          VALUES (NEW.tenant_id, NEW.integration_id, NEW.session_id, NEW.generation, NEW.stream_id, NEW.assessment_id, 1)
          ON CONFLICT (tenant_id, integration_id, session_id, generation, stream_id, assessment_id) DO UPDATE SET last_sequence = counter.last_sequence + 1
          RETURNING last_sequence INTO NEW.stream_sequence;
      END IF;
      RETURN NEW;
    END
    $sequence$;
    CREATE TRIGGER kafka_outbox_sequence BEFORE INSERT ON public.outbox
      FOR EACH ROW EXECUTE FUNCTION public.allocate_kafka_sequence();

    CREATE TABLE public.kafka_event_cursor (
      consumer_group text NOT NULL,
      stream_key text NOT NULL,
      last_sequence bigint NOT NULL DEFAULT 0 CHECK (last_sequence BETWEEN 0 AND 9007199254740991),
      PRIMARY KEY (consumer_group, stream_key)
    );
    CREATE TABLE public.kafka_event_inbox (
      consumer_group text NOT NULL,
      stream_key text NOT NULL,
      stream_sequence bigint NOT NULL CHECK (stream_sequence BETWEEN 1 AND 9007199254740991),
      message_id uuid NOT NULL,
      canonical_hash text NOT NULL CHECK (canonical_hash ~ '^[0-9a-f]{64}$'),
      received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (consumer_group, stream_key, stream_sequence),
      UNIQUE (consumer_group, message_id),
      FOREIGN KEY (consumer_group, stream_key) REFERENCES public.kafka_event_cursor (consumer_group, stream_key)
    );
    CREATE TABLE public.kafka_partition_block (
      consumer_group text NOT NULL,
      topic text NOT NULL,
      partition integer NOT NULL CHECK (partition >= 0),
      blocked_offset bigint NOT NULL CHECK (blocked_offset >= 0),
      reason text NOT NULL CHECK (reason IN ('INVALID_EVENT', 'SEQUENCE_GAP', 'EVENT_CONFLICT')),
      blocked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (consumer_group, topic, partition)
    );
    REVOKE ALL ON public.kafka_event_cursor, public.kafka_event_inbox, public.kafka_partition_block, public.kafka_stream_counter FROM PUBLIC;

    ALTER TABLE public.kafka_stream_counter ENABLE ROW LEVEL SECURITY;
    CREATE POLICY kafka_counter_scope ON public.kafka_stream_counter TO fraud_engine_app USING (
      tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid AND
      integration_id = nullif(current_setting('fraud.integration_id', true), '') AND
      session_id = nullif(current_setting('fraud.session_id', true), '')::uuid AND
      generation = nullif(current_setting('fraud.generation', true), '')::bigint
    );
    GRANT SELECT, INSERT, UPDATE (last_sequence) ON public.kafka_stream_counter TO fraud_engine_app;
    GRANT SELECT, INSERT ON public.kafka_event_inbox, public.kafka_partition_block TO fraud_engine_kafka;
    GRANT SELECT, INSERT, UPDATE (last_sequence) ON public.kafka_event_cursor TO fraud_engine_kafka;


    CREATE FUNCTION public.claim_kafka_delivery(lease uuid)
      RETURNS TABLE (topic text, attempt integer, envelope jsonb)
      LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $claim$
        WITH candidates AS (
          SELECT delivery.message_id, delivery.destination
          FROM public.outbox_delivery delivery
          JOIN public.outbox event ON event.message_id = delivery.message_id
          WHERE delivery.destination IN ('fe.assessments.v1')
            AND delivery.destination = event.stream_id || '.v1'
            AND delivery.status = 'PENDING'
            AND delivery.attempts < 8
            AND delivery.available_at <= clock_timestamp()
            AND NOT EXISTS (
              SELECT FROM public.outbox prior
              JOIN public.outbox_delivery earlier ON earlier.message_id = prior.message_id
              WHERE prior.tenant_id = event.tenant_id AND prior.integration_id = event.integration_id AND prior.session_id = event.session_id AND prior.generation = event.generation AND prior.stream_id = event.stream_id AND prior.assessment_id = event.assessment_id
                AND prior.stream_sequence < event.stream_sequence
                AND earlier.destination = delivery.destination
                AND earlier.status <> 'CONFIRMED'
            )
          ORDER BY delivery.available_at, delivery.message_id
          LIMIT 8 FOR UPDATE OF delivery SKIP LOCKED
        ), leased AS (
          UPDATE public.outbox_delivery delivery
          SET relay_token = lease, attempts = delivery.attempts + 1,
              available_at = clock_timestamp() + interval '20 seconds'
          FROM candidates
          WHERE delivery.message_id = candidates.message_id AND delivery.destination = candidates.destination
          RETURNING delivery.message_id, delivery.destination, delivery.attempts
        )
        SELECT leased.destination, leased.attempts,
          jsonb_strip_nulls(jsonb_build_object(
            'messageId', claimed.message_id, 'type', claimed.type, 'schemaVersion', claimed.schema_version,
            'occurredAt', to_char(claimed.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'producer', 'fraud-engine', 'correlationId', claimed.correlation_id,
            'causationId', claimed.causation_id, 'traceparent', claimed.traceparent,
            'aggregateId', claimed.assessment_id, 'aggregateVersion', claimed.aggregate_version,
            'streamId', claimed.stream_id, 'streamSequence', claimed.stream_sequence,
            'tenantId', claimed.tenant_id, 'scope', jsonb_build_object('tenantId', claimed.tenant_id, 'integrationId', claimed.integration_id, 'sessionId', claimed.session_id, 'generation', claimed.generation),
            'demoSessionId', CASE WHEN claimed.generation > 0 THEN claimed.session_id END,
            'demoGenerationId', NULLIF(claimed.generation, 0)
          )) || jsonb_build_object('payload', claimed.payload)
        FROM leased JOIN public.outbox claimed ON claimed.message_id = leased.message_id
      $claim$;
    REVOKE ALL ON FUNCTION public.claim_kafka_delivery(uuid) FROM PUBLIC;

    CREATE FUNCTION public.settle_kafka_delivery(id uuid, topic text, lease uuid, published boolean)
      RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $settle$
        WITH changed AS (
          UPDATE public.outbox_delivery AS delivery
          SET status = CASE WHEN published THEN 'CONFIRMED' ELSE 'PENDING' END,
              confirmed_at = CASE WHEN published THEN clock_timestamp() ELSE NULL END,
              relay_token = NULL,
              available_at = clock_timestamp() + CASE WHEN published THEN interval '0 seconds'
                ELSE least(30, 1 << least(delivery.attempts - 1, 5)) * interval '1 second' END
          WHERE message_id = id AND destination = topic AND relay_token = lease
            AND destination IN ('fe.assessments.v1') AND status = 'PENDING'
          RETURNING 1
        )
        SELECT EXISTS (SELECT FROM changed)
      $settle$;
    REVOKE ALL ON FUNCTION public.settle_kafka_delivery(uuid, text, uuid, boolean) FROM PUBLIC;
    CREATE FUNCTION public.has_blocked_kafka_delivery() RETURNS boolean
      LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $blocked$
        SELECT EXISTS (
          SELECT FROM public.outbox_delivery
          WHERE destination IN ('fe.assessments.v1') AND status = 'PENDING'
            AND attempts >= 8 AND available_at <= clock_timestamp()
        )
      $blocked$;
    REVOKE ALL ON FUNCTION public.has_blocked_kafka_delivery() FROM PUBLIC;

    GRANT EXECUTE ON FUNCTION public.claim_kafka_delivery(uuid), public.settle_kafka_delivery(uuid, text, uuid, boolean), public.has_blocked_kafka_delivery()
      TO fraud_engine_kafka;

  `);
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve Kafka event history");
}
