import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE public.assessment_policy_revision
      ADD COLUMN published_at timestamptz NOT NULL DEFAULT clock_timestamp();
    ALTER TABLE public.assessment_policy_active
      ADD COLUMN activation_id uuid NOT NULL DEFAULT gen_random_uuid();

    CREATE TABLE public.policy_activation (
      tenant_id uuid NOT NULL,
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      version text NOT NULL,
      previous_id uuid,
      change_id uuid,
      activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (tenant_id, id),
      UNIQUE (tenant_id, id, version),
      UNIQUE (tenant_id, change_id),
      FOREIGN KEY (tenant_id, version) REFERENCES public.assessment_policy_revision (tenant_id, version),
      FOREIGN KEY (tenant_id, previous_id) REFERENCES public.policy_activation (tenant_id, id),
      CHECK ((previous_id IS NULL) = (change_id IS NULL))
    );
    INSERT INTO public.policy_activation (tenant_id, id, version)
      SELECT tenant_id, activation_id, version FROM public.assessment_policy_active;
    ALTER TABLE public.assessment_policy_active ADD CONSTRAINT policy_active_activation
      FOREIGN KEY (tenant_id, activation_id, version) REFERENCES public.policy_activation (tenant_id, id, version);

    CREATE FUNCTION public.bootstrap_policy_activation() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $bootstrap$
    BEGIN
      INSERT INTO public.policy_activation (tenant_id, id, version)
        VALUES (NEW.tenant_id, NEW.activation_id, NEW.version);
      RETURN NEW;
    END
    $bootstrap$;
    CREATE TRIGGER policy_activation_bootstrap BEFORE INSERT ON public.assessment_policy_active
      FOR EACH ROW EXECUTE FUNCTION public.bootstrap_policy_activation();

    CREATE TABLE public.policy_change (
      tenant_id uuid NOT NULL,
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      kind text NOT NULL CHECK (kind IN ('PUBLISH', 'ROLLBACK')),
      state text NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'PUBLISHED')),
      base_activation_id uuid NOT NULL,
      target_version text,
      definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
      digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
      justification text NOT NULL CHECK (length(btrim(justification)) BETWEEN 1 AND 500),
      author_subject text NOT NULL,
      reviewer_subject text CHECK (reviewer_subject <> author_subject),
      approved_digest text,
      test_evidence jsonb CHECK (jsonb_typeof(test_evidence) = 'object'),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (tenant_id, id),
      FOREIGN KEY (tenant_id, base_activation_id) REFERENCES public.policy_activation (tenant_id, id),
      FOREIGN KEY (tenant_id, target_version) REFERENCES public.assessment_policy_revision (tenant_id, version),
      CHECK ((kind = 'ROLLBACK') = (target_version IS NOT NULL)),
      CHECK ((state = 'DRAFT') = (test_evidence IS NULL)),
      CHECK ((state IN ('DRAFT', 'PENDING_APPROVAL')) = (reviewer_subject IS NULL)),
      CHECK ((state IN ('APPROVED', 'PUBLISHED')) = (approved_digest IS NOT NULL)),
      CHECK (approved_digest IS NULL OR approved_digest = digest)
    );
    CREATE INDEX policy_change_recent ON public.policy_change (tenant_id, created_at DESC, id);
    ALTER TABLE public.policy_activation ADD FOREIGN KEY (tenant_id, change_id)
      REFERENCES public.policy_change (tenant_id, id);

    CREATE FUNCTION public.guard_policy_change() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $guard$
    BEGIN
      IF OLD.state <> 'DRAFT' AND
        (NEW.definition, NEW.digest, NEW.justification, NEW.test_evidence)
        IS DISTINCT FROM (OLD.definition, OLD.digest, OLD.justification, OLD.test_evidence) THEN
        RAISE EXCEPTION 'Submitted policies are immutable' USING ERRCODE = '23514';
      END IF;
      IF NOT (
        (OLD.state = 'DRAFT' AND NEW.state IN ('DRAFT', 'PENDING_APPROVAL'))
        OR (OLD.state = 'PENDING_APPROVAL' AND NEW.state IN ('APPROVED', 'REJECTED'))
        OR (OLD.state = 'APPROVED' AND NEW.state = 'PUBLISHED' AND current_user <> session_user
            AND NEW.reviewer_subject = OLD.reviewer_subject AND NEW.approved_digest = OLD.approved_digest)
      ) THEN
        RAISE EXCEPTION 'Illegal policy transition' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END
    $guard$;
    CREATE TRIGGER policy_change_guard BEFORE UPDATE ON public.policy_change
      FOR EACH ROW EXECUTE FUNCTION public.guard_policy_change();

    CREATE TABLE public.policy_change_audit (
      tenant_id uuid NOT NULL,
      change_id uuid NOT NULL,
      position bigint GENERATED ALWAYS AS IDENTITY,
      action text NOT NULL CHECK (action IN ('CREATED','EDITED','SUBMITTED','APPROVED','REJECTED','PUBLISHED')),
      actor_subject text NOT NULL,
      justification text NOT NULL CHECK (length(btrim(justification)) BETWEEN 1 AND 500),
      digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (tenant_id, change_id, position),
      FOREIGN KEY (tenant_id, change_id) REFERENCES public.policy_change (tenant_id, id)
    );

    CREATE FUNCTION public.reject_policy_revision_mutation() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $immutable$
    BEGIN
      RAISE EXCEPTION 'Published policy editions are immutable' USING ERRCODE = '23514';
    END
    $immutable$;
    CREATE TRIGGER policy_revision_immutable BEFORE UPDATE OR DELETE ON public.assessment_policy_revision
      FOR EACH ROW EXECUTE FUNCTION public.reject_policy_revision_mutation();
  `);
  for (const table of [
    "policy_activation",
    "policy_change",
    "policy_change_audit",
  ]) {
    await db.raw(`
      ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
      CREATE POLICY policy_tenant_scope ON public.${table} TO fraud_engine_app USING (
        tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid
      );
      REVOKE ALL ON public.${table} FROM PUBLIC, fraud_engine_app;
      GRANT SELECT ON public.${table} TO fraud_engine_app;
    `);
  }
  await db.raw(`
    GRANT INSERT (tenant_id, kind, base_activation_id, target_version, definition, digest, justification, author_subject)
      ON public.policy_change TO fraud_engine_app;
    GRANT UPDATE (state, definition, digest, justification, reviewer_subject, approved_digest, test_evidence)
      ON public.policy_change TO fraud_engine_app;
    GRANT INSERT ON public.policy_change_audit TO fraud_engine_app;

    CREATE FUNCTION public.activate_assessment_policy(
      tenant uuid, change uuid, actor text, expected uuid, approved text, reason text
    ) RETURNS uuid
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $activate$
    DECLARE
      proposal public.policy_change%ROWTYPE;
      current_policy public.assessment_policy_active%ROWTYPE;
      next_version text;
      next_activation uuid;
    BEGIN
      IF session_user <> 'fraud_engine_app' OR
        tenant IS DISTINCT FROM nullif(current_setting('fraud.tenant_id', true), '')::uuid THEN
        RAISE EXCEPTION 'POLICY_FORBIDDEN' USING ERRCODE = 'P0403';
      END IF;
      SELECT * INTO proposal FROM public.policy_change
        WHERE tenant_id = tenant AND id = change FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'POLICY_NOT_FOUND' USING ERRCODE = 'P0404'; END IF;
      IF actor = proposal.author_subject OR actor = proposal.reviewer_subject THEN
        RAISE EXCEPTION 'POLICY_SEPARATION_REQUIRED' USING ERRCODE = 'P0423';
      END IF;

      -- An identical retry by the original publisher returns its existing activation.
      IF proposal.state = 'PUBLISHED' AND proposal.base_activation_id = expected
        AND proposal.approved_digest = approved THEN
        SELECT a.id INTO next_activation FROM public.policy_activation a
          JOIN public.policy_change_audit audit ON audit.tenant_id = a.tenant_id AND audit.change_id = a.change_id
          WHERE a.tenant_id = tenant AND a.change_id = change
            AND audit.action = 'PUBLISHED' AND audit.actor_subject = actor AND audit.justification = reason;
        IF FOUND THEN RETURN next_activation; END IF;
      END IF;

      IF proposal.state <> 'APPROVED' OR proposal.approved_digest IS DISTINCT FROM approved THEN
        RAISE EXCEPTION 'POLICY_CHANGE_CONFLICT' USING ERRCODE = 'P0409';
      END IF;
      SELECT * INTO current_policy FROM public.assessment_policy_active
        WHERE tenant_id = tenant FOR UPDATE;
      IF NOT FOUND OR current_policy.activation_id IS DISTINCT FROM expected
        OR proposal.base_activation_id IS DISTINCT FROM expected THEN
        RAISE EXCEPTION 'POLICY_ACTIVATION_CONFLICT' USING ERRCODE = 'P0412';
      END IF;

      IF proposal.kind = 'ROLLBACK' THEN
        next_version := proposal.target_version;
        IF NOT EXISTS (
          SELECT 1 FROM public.assessment_policy_revision
          WHERE tenant_id = tenant AND version = next_version AND definition = proposal.definition
        ) THEN RAISE EXCEPTION 'POLICY_CHANGE_CONFLICT' USING ERRCODE = 'P0409'; END IF;
      ELSE
        next_version := 'policy-' || proposal.id::text;
        INSERT INTO public.assessment_policy_revision (tenant_id, version, definition)
          VALUES (tenant, next_version, proposal.definition);
      END IF;
      INSERT INTO public.policy_activation (tenant_id, version, previous_id, change_id)
        VALUES (tenant, next_version, expected, change) RETURNING id INTO next_activation;
      UPDATE public.assessment_policy_active SET version = next_version, activation_id = next_activation
        WHERE tenant_id = tenant;
      UPDATE public.policy_change SET state = 'PUBLISHED' WHERE tenant_id = tenant AND id = change;
      INSERT INTO public.policy_change_audit (tenant_id, change_id, action, actor_subject, justification, digest)
        VALUES (tenant, change, 'PUBLISHED', actor, reason, approved);
      RETURN next_activation;
    END
    $activate$;
    REVOKE ALL ON FUNCTION public.activate_assessment_policy(uuid, uuid, text, uuid, text, text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.activate_assessment_policy(uuid, uuid, text, uuid, text, text) TO fraud_engine_app;
  `);
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve the policy audit");
}
