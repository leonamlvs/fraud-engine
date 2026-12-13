import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE public.demo_session_local ADD COLUMN expired_at timestamptz;
    UPDATE public.demo_session_local SET expired_at = least(expires_at, statement_timestamp())
    WHERE coordinator_hash IS NOT NULL AND state IN ('EXPIRED', 'PURGED');

    CREATE FUNCTION public.record_coordinated_demo_expiry() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
    BEGIN
      NEW.expired_at := least(NEW.expires_at, clock_timestamp());
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER record_coordinated_demo_expiry BEFORE UPDATE OF state ON public.demo_session_local
      FOR EACH ROW WHEN (NEW.coordinator_hash IS NOT NULL AND NEW.state = 'EXPIRED' AND OLD.state <> 'EXPIRED')
      EXECUTE FUNCTION public.record_coordinated_demo_expiry();

    CREATE INDEX demo_coordinated_retention
      ON public.demo_session_local (coalesce(expired_at, expires_at), tenant_id, session_id)
      WHERE coordinator_hash IS NOT NULL AND state = 'EXPIRED';

    CREATE FUNCTION public.purge_coordinated_demo_batch() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      expired public.demo_session_local%ROWTYPE;
      relation text;
      remaining integer := 128;
      removed integer;
    BEGIN
      IF session_user <> 'fraud_engine_app' THEN RETURN; END IF;
      SELECT session.* INTO expired FROM public.demo_session_local AS session
      WHERE session.coordinator_hash IS NOT NULL AND session.state = 'EXPIRED'
        AND coalesce(session.expired_at, session.expires_at) <= statement_timestamp() - interval '24 hours'
        AND session.expires_at <= statement_timestamp()
        AND NOT EXISTS (SELECT FROM public.assessment_execution AS work
          WHERE work.tenant_id = session.tenant_id AND work.session_id = session.session_id AND work.state <> 'FINISHED')
      ORDER BY coalesce(session.expired_at, session.expires_at), session.tenant_id, session.session_id
      LIMIT 1 FOR UPDATE OF session SKIP LOCKED;
      IF NOT FOUND THEN RETURN; END IF;

      -- The budget is shared by tenants of the same session. Serialize their final cleanup.
      PERFORM pg_advisory_xact_lock(hashtextextended('demo-retention:' || expired.session_id, 0));
      FOREACH relation IN ARRAY ARRAY[
        'outbox_delivery', 'outbox', 'inbox', 'kafka_stream_counter',
        'review_action', 'review_case', 'assessment_result', 'assessment_provider_attempt',
        'assessment_workflow_checkpoint', 'assessment_execution', 'feedback_request',
        'feedback_revision', 'feedback_source', 'assessment_snapshot', 'velocity_occurrence',
        'idempotency_record', 'assessment_acceptance', 'demo_coordinated_reset'
      ] LOOP
        EXECUTE format(
          'DELETE FROM public.%1$I WHERE ctid IN
            (SELECT ctid FROM public.%1$I WHERE tenant_id = $1 AND session_id = $2 LIMIT $3)', relation
        ) USING expired.tenant_id, expired.session_id, remaining;
        GET DIAGNOSTICS removed = ROW_COUNT;
        remaining := remaining - removed;
        IF remaining = 0 THEN RETURN; END IF;
      END LOOP;

      IF NOT EXISTS (SELECT FROM public.demo_session_local
        WHERE session_id = expired.session_id AND tenant_id <> expired.tenant_id) THEN
        DELETE FROM public.demo_assessment_usage WHERE ctid IN
          (SELECT ctid FROM public.demo_assessment_usage WHERE session_id = expired.session_id LIMIT remaining);
        GET DIAGNOSTICS removed = ROW_COUNT;
        IF removed = remaining THEN RETURN; END IF;
      END IF;
      DELETE FROM public.demo_session_local WHERE tenant_id = expired.tenant_id AND session_id = expired.session_id;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.purge_coordinated_demo_batch() FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.purge_coordinated_demo_batch() TO fraud_engine_app;
  `);
}

export async function down(): Promise<void> {
  throw new Error(
    "Use a forward migration to preserve coordinated demo retention",
  );
}
