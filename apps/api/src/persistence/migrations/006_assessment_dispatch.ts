import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE public.assessment_tenant_load (
      tenant_id uuid PRIMARY KEY REFERENCES public.tenant (id),
      pending integer NOT NULL DEFAULT 0 CHECK (pending >= 0),
      running integer NOT NULL DEFAULT 0 CHECK (running BETWEEN 0 AND 2 AND running <= pending)
    );

    CREATE TABLE public.assessment_worker_slot (
      position smallint PRIMARY KEY CHECK (position BETWEEN 1 AND 4),
      fence uuid UNIQUE,
      UNIQUE (position, fence)
    );
    INSERT INTO public.assessment_worker_slot (position) SELECT generate_series(1, 4);

    CREATE TABLE public.assessment_execution (
      tenant_id uuid NOT NULL, session_id uuid NOT NULL, generation bigint NOT NULL, integration_id text NOT NULL,
      assessment_id uuid NOT NULL,
      state text NOT NULL DEFAULT 'RECEIVED' CHECK (state IN ('RECEIVED', 'QUEUED', 'RUNNING', 'FINISHED')),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
      available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      fence uuid UNIQUE,
      slot smallint,
      lease_until timestamptz,
      last_lease_expired_at timestamptz,
      PRIMARY KEY (tenant_id, session_id, generation, integration_id, assessment_id),
      FOREIGN KEY (tenant_id, session_id, generation, integration_id, assessment_id)
        REFERENCES public.assessment_snapshot (tenant_id, session_id, generation, integration_id, assessment_id),
      FOREIGN KEY (slot, fence) REFERENCES public.assessment_worker_slot (position, fence),
      CHECK ((state IN ('QUEUED', 'RUNNING') AND attempts > 0 AND fence IS NOT NULL AND lease_until IS NOT NULL AND slot IS NOT NULL)
        OR (state IN ('RECEIVED', 'FINISHED') AND fence IS NULL AND lease_until IS NULL AND slot IS NULL))
    );
    CREATE INDEX assessment_execution_pending
      ON public.assessment_execution (tenant_id, session_id, generation, integration_id, available_at, assessment_id)
      WHERE state <> 'FINISHED';

    INSERT INTO public.assessment_execution
      (tenant_id, session_id, generation, integration_id, assessment_id, available_at)
    SELECT s.tenant_id, s.session_id, s.generation, s.integration_id, s.assessment_id, a.accepted_at
    FROM public.assessment_snapshot s
    JOIN public.assessment_acceptance a USING (tenant_id, session_id, generation, integration_id, assessment_id)
    LEFT JOIN public.assessment_result r USING (tenant_id, session_id, generation, integration_id, assessment_id)
    WHERE r.assessment_id IS NULL;

    INSERT INTO public.assessment_tenant_load (tenant_id, pending)
    SELECT tenant_id, count(*) FROM public.assessment_execution GROUP BY tenant_id;

    ALTER TABLE public.assessment_tenant_load ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.assessment_execution ENABLE ROW LEVEL SECURITY;

    CREATE POLICY tenant_load_scope ON public.assessment_tenant_load TO fraud_engine_app
      USING (tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid);
    CREATE POLICY execution_scope ON public.assessment_execution TO fraud_engine_app USING (
      tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid AND
      session_id = nullif(current_setting('fraud.session_id', true), '')::uuid AND
      generation = nullif(current_setting('fraud.generation', true), '')::bigint AND
      integration_id = nullif(current_setting('fraud.integration_id', true), '')
    );

    GRANT SELECT, INSERT ON public.assessment_tenant_load, public.assessment_execution TO fraud_engine_app;
    GRANT UPDATE (pending, running) ON public.assessment_tenant_load TO fraud_engine_app;
    GRANT UPDATE (state, attempts, available_at, fence, slot, lease_until, last_lease_expired_at)
      ON public.assessment_execution TO fraud_engine_app;

    -- Global slots contain only opaque tokens. Scope and assessment data remain behind RLS.
    GRANT SELECT, UPDATE (fence) ON public.assessment_worker_slot TO fraud_engine_app;

    -- Discover only active standalone routing scopes, including work accepted before a grant was revoked.
    CREATE FUNCTION public.pending_assessment_scopes()
      RETURNS TABLE (tenant_id uuid, integration_id text)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $scope$
        SELECT DISTINCT execution.tenant_id, execution.integration_id
        FROM public.assessment_execution execution
        WHERE execution.state <> 'FINISHED' AND execution.generation = 0
          AND execution.session_id = '00000000-0000-0000-0000-000000000000'::uuid
        ORDER BY 1, 2
      $scope$;
    REVOKE ALL ON FUNCTION public.pending_assessment_scopes() FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.pending_assessment_scopes() TO fraud_engine_app;

    ALTER TABLE public.outbox_delivery ADD COLUMN relay_token uuid;
    ALTER TABLE public.outbox_delivery DROP CONSTRAINT outbox_delivery_status_check;
    ALTER TABLE public.outbox_delivery ADD CONSTRAINT outbox_delivery_status_check
      CHECK (status IN ('PENDING', 'CONFIRMED', 'ABANDONED'));
    ALTER TABLE public.outbox_delivery ADD CONSTRAINT outbox_delivery_relay_pending
      CHECK (relay_token IS NULL OR status = 'PENDING');
    GRANT UPDATE (status, attempts, available_at, confirmed_at, relay_token)
      ON public.outbox_delivery TO fraud_engine_app;

    UPDATE public.outbox_delivery d SET destination = 'fe.assessment.audit.v1'
    FROM public.outbox o
    WHERE d.message_id = o.message_id AND d.destination = 'fe.assessment.execute.v1'
      AND o.type = 'assessment.received';
  `);
}

export async function down(): Promise<void> {
  throw new Error(
    "Use a forward migration to preserve assessment execution history",
  );
}
