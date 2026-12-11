import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE public.demo_session_local ADD COLUMN coordinator_hash text
      CHECK (coordinator_hash ~ '^[0-9a-f]{64}$');

    CREATE TABLE public.demo_coordinated_reset (
      tenant_id uuid NOT NULL,
      session_id uuid NOT NULL,
      reset_id uuid NOT NULL,
      generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
      phase integer NOT NULL CHECK (phase BETWEEN 1 AND 3),
      PRIMARY KEY (tenant_id, session_id, reset_id),
      UNIQUE (tenant_id, session_id, generation),
      FOREIGN KEY (tenant_id, session_id) REFERENCES public.demo_session_local (tenant_id, session_id)
    );

    -- The caller already holds the session lock exclusively. This follows the
    -- execution -> capacity -> worker slot order used to settle normal work.
    CREATE FUNCTION public.retire_coordinated_assessments(tenant uuid, session_key uuid, old_generation bigint)
    RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      job public.assessment_execution%ROWTYPE;
    BEGIN
      FOR job IN SELECT * FROM public.assessment_execution e
        WHERE e.tenant_id = tenant AND e.session_id = session_key AND e.generation = old_generation
          AND e.state <> 'FINISHED' ORDER BY e.assessment_id FOR UPDATE
      LOOP
        UPDATE public.assessment_execution SET state = 'FINISHED', fence = NULL, slot = NULL, lease_until = NULL
          WHERE assessment_id = job.assessment_id;
        UPDATE public.assessment_tenant_load SET pending = pending - 1,
          running = running - CASE WHEN job.fence IS NULL THEN 0 ELSE 1 END WHERE tenant_id = tenant;
        IF job.fence IS NOT NULL THEN
          UPDATE public.assessment_worker_slot SET fence = NULL WHERE position = job.slot AND fence = job.fence;
          UPDATE public.outbox_delivery SET status = 'ABANDONED', relay_token = NULL
            WHERE message_id = job.fence AND destination = 'fe.assessment.execute.v1' AND status = 'PENDING';
        END IF;
      END LOOP;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.retire_coordinated_assessments(uuid, uuid, bigint) FROM PUBLIC;

    CREATE FUNCTION public.coordinate_demo_reset(tenant uuid, session_key uuid, owner_hash text, operation_id uuid,
      next_generation bigint, expiry timestamptz, requested_phase integer)
    RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      local_session public.demo_session_local%ROWTYPE;
      operation public.demo_coordinated_reset%ROWTYPE;
    BEGIN
      IF session_user <> 'fraud_engine_app'
        OR tenant IS DISTINCT FROM nullif(current_setting('fraud.tenant_id', true), '')::uuid
        OR owner_hash IS NULL OR owner_hash !~ '^[0-9a-f]{64}$'
        OR requested_phase NOT BETWEEN 1 AND 3 THEN RETURN 403; END IF;
      IF expiry <= clock_timestamp() OR expiry > clock_timestamp() + interval '2 hours' THEN RETURN 410; END IF;
      IF next_generation = 1 AND requested_phase = 1 THEN
        INSERT INTO public.demo_session_local (tenant_id, session_id, current_generation, state, seed_version, expires_at, coordinator_hash)
          VALUES (tenant, session_key, 1, 'PROVISIONING', 'tenant-policy-v1', expiry, owner_hash)
          ON CONFLICT (tenant_id, session_id) DO NOTHING;
      END IF;
      SELECT * INTO local_session FROM public.demo_session_local
        WHERE tenant_id = tenant AND session_id = session_key AND coordinator_hash = owner_hash FOR UPDATE;
      IF NOT FOUND THEN RETURN 404; END IF;
      IF local_session.expires_at <= clock_timestamp() OR local_session.state IN ('EXPIRED', 'PURGED') THEN RETURN 410; END IF;
      IF local_session.expires_at <> expiry THEN RETURN 409; END IF;
      SELECT * INTO operation FROM public.demo_coordinated_reset
        WHERE tenant_id = tenant AND session_id = session_key AND reset_id = operation_id;
      IF FOUND THEN
        IF operation.generation <> next_generation THEN RETURN 409; END IF;
        IF operation.phase >= requested_phase THEN RETURN 200; END IF;
        IF operation.phase <> requested_phase - 1 OR local_session.current_generation <> next_generation
          OR local_session.state NOT IN ('PROVISIONING', 'RESETTING') THEN RETURN 409; END IF;
        IF requested_phase = 2 AND NOT EXISTS (
          SELECT FROM public.assessment_policy_active pointer WHERE pointer.tenant_id = tenant
        ) THEN RETURN 409; END IF;
        IF requested_phase = 3 THEN
          UPDATE public.demo_session_local SET state = 'READY' WHERE tenant_id = tenant AND session_id = session_key;
        END IF;
        UPDATE public.demo_coordinated_reset SET phase = requested_phase
          WHERE tenant_id = tenant AND session_id = session_key AND reset_id = operation_id;
      ELSE
        IF requested_phase <> 1 OR
          (next_generation = 1 AND local_session.state <> 'PROVISIONING') OR
          (next_generation > 1 AND (local_session.current_generation + 1 <> next_generation OR local_session.state <> 'READY'))
          THEN RETURN 409; END IF;
        INSERT INTO public.demo_coordinated_reset (tenant_id, session_id, reset_id, generation, phase)
          VALUES (tenant, session_key, operation_id, next_generation, requested_phase)
          ON CONFLICT (tenant_id, session_id, generation) DO NOTHING;
        IF NOT FOUND THEN RETURN 409; END IF;
        IF next_generation > 1 THEN
          PERFORM public.retire_coordinated_assessments(tenant, session_key, next_generation - 1);
          UPDATE public.demo_session_local SET current_generation = next_generation, state = 'RESETTING'
            WHERE tenant_id = tenant AND session_id = session_key;
        END IF;
      END IF;
      IF expiry <= clock_timestamp() THEN RAISE EXCEPTION 'Demo session expired' USING ERRCODE = 'P0004'; END IF;
      RETURN 200;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.coordinate_demo_reset(uuid, uuid, text, uuid, bigint, timestamptz, integer) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.coordinate_demo_reset(uuid, uuid, text, uuid, bigint, timestamptz, integer) TO fraud_engine_app;

    CREATE FUNCTION public.owns_coordinated_demo(tenant uuid, session_key uuid, owner_hash text)
    RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      SELECT session_user = 'fraud_engine_app'
          AND tenant = nullif(current_setting('fraud.tenant_id', true), '')::uuid
          AND EXISTS (SELECT FROM public.demo_session_local
            WHERE tenant_id = tenant AND session_id = session_key AND coordinator_hash = owner_hash)
    $$;
    REVOKE ALL ON FUNCTION public.owns_coordinated_demo(uuid, uuid, text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.owns_coordinated_demo(uuid, uuid, text) TO fraud_engine_app;

    CREATE FUNCTION public.pending_coordinated_demo_scopes()
    RETURNS TABLE (tenant_id uuid, integration_id text, session_id uuid, generation bigint)
    LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      SELECT DISTINCT e.tenant_id, e.integration_id, e.session_id, e.generation
        FROM public.assessment_execution e JOIN public.demo_session_local s USING (tenant_id, session_id)
        WHERE session_user = 'fraud_engine_app' AND s.coordinator_hash IS NOT NULL
          AND e.state <> 'FINISHED' AND s.current_generation = e.generation
          AND s.state = 'READY' AND s.expires_at > clock_timestamp()
        ORDER BY e.tenant_id, e.integration_id, e.session_id, e.generation
    $$;
    REVOKE ALL ON FUNCTION public.pending_coordinated_demo_scopes() FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.pending_coordinated_demo_scopes() TO fraud_engine_app;

    CREATE FUNCTION public.expire_coordinated_demo_sessions() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      expired public.demo_session_local%ROWTYPE;
    BEGIN
      IF session_user <> 'fraud_engine_app' THEN RETURN; END IF;
      FOR expired IN SELECT * FROM public.demo_session_local
        WHERE coordinator_hash IS NOT NULL AND state NOT IN ('EXPIRED', 'PURGED') AND expires_at <= clock_timestamp()
        ORDER BY expires_at, tenant_id, session_id LIMIT 8 FOR UPDATE SKIP LOCKED
      LOOP
        PERFORM public.retire_coordinated_assessments(expired.tenant_id, expired.session_id, expired.current_generation);
        UPDATE public.demo_session_local SET state = 'EXPIRED'
          WHERE tenant_id = expired.tenant_id AND session_id = expired.session_id;
      END LOOP;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.expire_coordinated_demo_sessions() FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.expire_coordinated_demo_sessions() TO fraud_engine_app;
  `);
}

export async function down(): Promise<void> {
  throw new Error(
    "Use a forward migration to preserve the coordinated reset history",
  );
}
