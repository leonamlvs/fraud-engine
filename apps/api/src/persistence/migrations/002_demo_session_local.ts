import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE public.demo_session_local (
      tenant_id uuid NOT NULL REFERENCES public.tenant (id),
      session_id uuid NOT NULL CHECK (session_id <> '00000000-0000-0000-0000-000000000000'),
      current_generation bigint NOT NULL CHECK (current_generation BETWEEN 1 AND 9007199254740991),
      state text NOT NULL CHECK (state IN ('PROVISIONING', 'READY', 'RESETTING', 'RESET_FAILED', 'EXPIRED', 'PURGED')),
      seed_version text NOT NULL CHECK (length(btrim(seed_version)) > 0),
      expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
      PRIMARY KEY (tenant_id, session_id)
    );

    ALTER TABLE public.demo_session_local ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON public.demo_session_local FROM PUBLIC, fraud_engine_app;

    CREATE FUNCTION public.prevent_demo_generation_regression() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
    BEGIN
      IF NEW.tenant_id <> OLD.tenant_id OR NEW.session_id <> OLD.session_id
        OR NEW.current_generation < OLD.current_generation THEN
        RAISE EXCEPTION 'Demo session identity and generation cannot regress'
          USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $$;

    CREATE TRIGGER demo_session_generation_monotonic
      BEFORE UPDATE ON public.demo_session_local
      FOR EACH ROW EXECUTE FUNCTION public.prevent_demo_generation_regression();

    -- Keep UPDATE privileges for row locking inside the guard. Runtime has no
    -- direct table grants; the owner function must explicitly match the tenant.
    CREATE FUNCTION public.lock_ready_demo_generation(
      authorized_tenant uuid, requested_session uuid, requested_generation bigint
    ) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      tracked_session public.demo_session_local%ROWTYPE;
    BEGIN
      IF session_user <> 'fraud_engine_app'
        OR authorized_tenant IS DISTINCT FROM nullif(current_setting('fraud.tenant_id', true), '')::uuid THEN
        RETURN false;
      END IF;

      SELECT * INTO tracked_session FROM public.demo_session_local
        WHERE tenant_id = authorized_tenant AND session_id = requested_session
        FOR SHARE;
      IF NOT FOUND THEN
        RETURN false;
      END IF;

      RETURN tracked_session.current_generation = requested_generation
        AND tracked_session.state = 'READY'
        AND tracked_session.expires_at > clock_timestamp();
    END;
    $$;

    REVOKE ALL ON FUNCTION public.lock_ready_demo_generation(uuid, uuid, bigint) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.lock_ready_demo_generation(uuid, uuid, bigint) TO fraud_engine_app;
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.raw(`
    DROP FUNCTION public.lock_ready_demo_generation(uuid, uuid, bigint);
    DROP TABLE public.demo_session_local;
    DROP FUNCTION public.prevent_demo_generation_regression();
  `);
}
