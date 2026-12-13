import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE public.demo_assessment_usage (
      session_id uuid NOT NULL,
      generation bigint NOT NULL CHECK (generation >= 0),
      accepted bigint NOT NULL CHECK (accepted > 0),
      PRIMARY KEY (session_id, generation)
    );
    REVOKE ALL ON public.demo_assessment_usage FROM PUBLIC, fraud_engine_app;

    CREATE FUNCTION public.count_demo_assessment() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    BEGIN
      -- Both tenants and all integrations of a demo session share the same budget.
      INSERT INTO public.demo_assessment_usage AS usage (session_id, generation, accepted)
        VALUES (NEW.session_id, 0, 1)
        ON CONFLICT (session_id, generation) DO UPDATE
          SET accepted = usage.accepted + 1 WHERE usage.accepted < 900;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Demo session assessment quota exceeded' USING ERRCODE = 'P0102';
      END IF;

      INSERT INTO public.demo_assessment_usage AS usage (session_id, generation, accepted)
        VALUES (NEW.session_id, NEW.generation, 1)
        ON CONFLICT (session_id, generation) DO UPDATE
          SET accepted = usage.accepted + 1 WHERE usage.accepted < 300;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Demo generation assessment quota exceeded' USING ERRCODE = 'P0101';
      END IF;
      RETURN NULL;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.count_demo_assessment() FROM PUBLIC;

    CREATE CONSTRAINT TRIGGER demo_assessment_quota AFTER INSERT ON public.assessment_acceptance
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.generation > 0)
      EXECUTE FUNCTION public.count_demo_assessment();

    INSERT INTO public.demo_assessment_usage (session_id, generation, accepted)
      SELECT session_id, coalesce(generation, 0), count(*)
      FROM public.assessment_acceptance WHERE generation > 0
      GROUP BY GROUPING SETS ((session_id), (session_id, generation));
  `);
}

export async function down(): Promise<void> {
  throw new Error(
    "Use a forward migration to preserve cumulative assessment usage",
  );
}
