import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE public.assessment_result
      DROP CONSTRAINT assessment_result_check,
      DROP CONSTRAINT assessment_result_decision_version_check,
      ADD CONSTRAINT assessment_result_outcome CHECK (
        (status = 'COMPLETED' AND decision IS NOT NULL AND score IS NOT NULL AND (
          (decision = 'APPROVE' AND reason_codes = ARRAY['RISK_APPROVED']) OR
          (decision = 'DECLINE' AND reason_codes = ARRAY['RISK_DECLINED'])
        )) OR
        (status = 'AWAITING_REVIEW' AND decision IS NOT NULL AND decision = 'REVIEW'
          AND score IS NOT NULL AND reason_codes = ARRAY['MANUAL_REVIEW']) OR
        (status = 'ERROR' AND decision IS NULL AND score IS NULL AND reason_codes = ARRAY['ASSESSMENT_ERROR']) OR
        (status = 'CANCELLED' AND decision IS NULL AND score IS NULL AND reason_codes = ARRAY['ASSESSMENT_CANCELLED'])
      ),
      ADD CHECK (decision_version = 1 OR (status = 'CANCELLED' AND decision_version = 2));
    GRANT UPDATE (status, decision, score, reason_codes, explanation, decided_at, decision_version)
      ON public.assessment_result TO fraud_engine_app;
  `);
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve assessment outcomes");
}
