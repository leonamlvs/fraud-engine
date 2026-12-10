import type { Knex } from "knex";

const scope = "tenant_id, session_id, generation, integration_id";
const rls = `
  tenant_id = nullif(current_setting('fraud.tenant_id', true), '')::uuid AND
  session_id = nullif(current_setting('fraud.session_id', true), '')::uuid AND
  generation = nullif(current_setting('fraud.generation', true), '')::bigint AND
  integration_id = nullif(current_setting('fraud.integration_id', true), '')
`;

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE public.assessment_result
      DROP CONSTRAINT assessment_result_check,
      ADD CONSTRAINT assessment_review_decision_version CHECK (
        decision_version = 1 OR (decision_version = 2 AND status IN ('CANCELLED','COMPLETED'))
      );

    CREATE TABLE public.review_case (
      tenant_id uuid NOT NULL, session_id uuid NOT NULL, generation bigint NOT NULL, integration_id text NOT NULL,
      assessment_id uuid NOT NULL, queue text NOT NULL DEFAULT 'default' CHECK (queue = 'default'),
      priority integer NOT NULL CHECK (priority BETWEEN 0 AND 100),
      opened_at timestamptz NOT NULL, sla_at timestamptz NOT NULL,
      initial_evidence jsonb NOT NULL CHECK (jsonb_typeof(initial_evidence) = 'object'),
      state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','CLAIMED','RESOLVED','CANCELLED')),
      fence bigint NOT NULL DEFAULT 0 CHECK (fence BETWEEN 0 AND 9007199254740991),
      owner_subject text, lease_until timestamptz,
      CHECK (sla_at = opened_at + interval '15 minutes'),
      CHECK ((state = 'CLAIMED' AND owner_subject IS NOT NULL AND lease_until IS NOT NULL)
        OR (state <> 'CLAIMED' AND owner_subject IS NULL AND lease_until IS NULL)),
      PRIMARY KEY (${scope}, assessment_id),
      FOREIGN KEY (${scope}, assessment_id) REFERENCES public.assessment_result (${scope}, assessment_id)
    );
    CREATE INDEX review_list_priority
      ON public.review_case (${scope}, queue, priority DESC, sla_at, opened_at, assessment_id);

    CREATE TABLE public.review_action (
      tenant_id uuid NOT NULL, session_id uuid NOT NULL, generation bigint NOT NULL, integration_id text NOT NULL,
      assessment_id uuid NOT NULL,
      position bigint GENERATED ALWAYS AS IDENTITY,
      action text NOT NULL CHECK (action IN ('CLAIMED','RENEWED','RELEASED','EXPIRED','RESOLVED','CANCELLED')),
      fence bigint NOT NULL CHECK (fence BETWEEN 1 AND 9007199254740991),
      actor_subject text, decision text CHECK (decision IN ('APPROVE','DECLINE')),
      justification text CHECK (length(justification) BETWEEN 1 AND 500),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CHECK ((action = 'RESOLVED' AND decision IS NOT NULL AND justification IS NOT NULL)
        OR (action <> 'RESOLVED' AND decision IS NULL AND justification IS NULL)),
      CHECK ((action IN ('EXPIRED','CANCELLED')) = (actor_subject IS NULL)),
      PRIMARY KEY (${scope}, assessment_id, position),
      FOREIGN KEY (${scope}, assessment_id) REFERENCES public.review_case (${scope}, assessment_id)
    );

    INSERT INTO public.review_case (${scope}, assessment_id, priority, opened_at, sla_at, initial_evidence)
    SELECT ${scope}, assessment_id, score, decided_at, decided_at + interval '15 minutes', explanation
    FROM public.assessment_result WHERE status = 'AWAITING_REVIEW';

    ALTER TABLE public.review_case ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.review_action ENABLE ROW LEVEL SECURITY;
    CREATE POLICY review_case_scope ON public.review_case TO fraud_engine_app USING (${rls});
    CREATE POLICY review_action_scope ON public.review_action TO fraud_engine_app USING (${rls});
    REVOKE ALL ON public.review_case, public.review_action FROM PUBLIC, fraud_engine_app;
    GRANT SELECT, INSERT ON public.review_case, public.review_action TO fraud_engine_app;
    GRANT UPDATE (state, fence, owner_subject, lease_until) ON public.review_case TO fraud_engine_app;
  `);
}

export async function down(): Promise<void> {
  throw new Error(
    "Use a forward migration to preserve the review audit history",
  );
}
