import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE FUNCTION public.expire_coordinated_demo_session(tenant uuid, session_key uuid, owner_hash text)
    RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      local_session public.demo_session_local%ROWTYPE;
    BEGIN
      IF session_user <> 'fraud_engine_app'
        OR tenant IS DISTINCT FROM nullif(current_setting('fraud.tenant_id', true), '')::uuid
        OR owner_hash IS NULL OR owner_hash !~ '^[0-9a-f]{64}$' THEN RETURN 403; END IF;

      -- Keep a terminal row even when the first prepare has not arrived.
      INSERT INTO public.demo_session_local (tenant_id, session_id, current_generation, state, seed_version, expires_at, coordinator_hash)
        VALUES (tenant, session_key, 1, 'EXPIRED', 'tenant-policy-v1', clock_timestamp(), owner_hash)
        ON CONFLICT (tenant_id, session_id) DO NOTHING;
      SELECT * INTO local_session FROM public.demo_session_local
        WHERE tenant_id = tenant AND session_id = session_key AND coordinator_hash = owner_hash FOR UPDATE;
      IF NOT FOUND THEN RETURN 404; END IF;
      IF local_session.state IN ('EXPIRED', 'PURGED') THEN RETURN 200; END IF;

      PERFORM public.retire_coordinated_assessments(tenant, session_key, local_session.current_generation);
      UPDATE public.demo_session_local SET state = 'EXPIRED'
        WHERE tenant_id = tenant AND session_id = session_key;
      RETURN 200;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.expire_coordinated_demo_session(uuid, uuid, text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.expire_coordinated_demo_session(uuid, uuid, text) TO fraud_engine_app;
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.raw(
    "DROP FUNCTION public.expire_coordinated_demo_session(uuid, uuid, text)",
  );
}
