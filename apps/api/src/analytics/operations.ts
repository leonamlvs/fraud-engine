import type { Knex } from "knex";
import { invalid, isRecord } from "../assessments/input";
import {
  type IntegrationScope,
  withIntegrationTransaction,
} from "../persistence/integration-scope";

export function parseOperationsWindow(query: unknown) {
  if (!isRecord(query) || Object.keys(query).some((key) => key !== "days"))
    throw invalid();
  const { days = "30" } = query;
  if (typeof days !== "string" || !/^(?:[1-9]|[1-8][0-9]|90)$/.test(days))
    throw invalid();
  return Number(days);
}

type DecisionCounts = {
  accepted: number;
  approved: number;
  declined: number;
  enteredReview: number;
  awaitingReview: number;
  awaitingDecision: number;
  errors: number;
  cancelled: number;
  decisionSamples: number;
  firstDecisionP95Ms: number | null;
};
type Breakdown = DecisionCounts & { label: string | null };
type Provider = {
  provider: string;
  calls: number;
  failures: number;
  circuitOpen: number;
  p95Ms: number | null;
};
type Queue = {
  queue: string;
  backlog: number;
  overdue: number;
  resolved: number;
  slaSamples: number;
  withinSla: number;
};
type Snapshot = {
  asOf: Date;
  from: Date;
  overview: DecisionCounts;
  byMethod: Breakdown[];
  byPolicy: Breakdown[];
  omittedPolicies: number;
  providers: Provider[];
  queues: Queue[];
};

export function createOperationsAnalytics(db: Knex) {
  return (scope: IntegrationScope, days: number) =>
    withIntegrationTransaction(db, scope, async (trx, identity) => {
      const {
        rows: [snapshot],
      } = await trx.raw<{ rows: Snapshot[] }>(
        `
        WITH period AS (
          SELECT statement_timestamp() AS "asOf",
            statement_timestamp() - (? * interval '1 day') AS "from"
        ), cohort AS MATERIALIZED (
          SELECT a.assessment_id, s.policy_version AS policy,
            CASE
              WHEN s.payload->'payments' @> '[{"method":"CARD"},{"method":"PIX"}]'::jsonb THEN 'MIXED'
              WHEN s.payload->'payments' @> '[{"method":"CARD"}]'::jsonb THEN 'CARD'
              WHEN s.payload->'payments' @> '[{"method":"PIX"}]'::jsonb THEN 'PIX'
              ELSE 'UNKNOWN'
            END AS method,
            r.status, r.decision, c.queue, c.state AS review_state, c.sla_at,
            extract(epoch FROM (CASE WHEN c.assessment_id IS NOT NULL THEN c.opened_at
              WHEN r.status = 'COMPLETED' THEN r.decided_at END - a.accepted_at)) * 1000 AS first_decision_ms
          FROM public.assessment_acceptance a
          CROSS JOIN period p
          LEFT JOIN public.assessment_snapshot s USING (assessment_id)
          LEFT JOIN public.assessment_result r USING (assessment_id)
          LEFT JOIN public.review_case c USING (assessment_id)
          WHERE a.tenant_id = ? AND a.integration_id = ? AND a.session_id = ? AND a.generation = 0
            AND a.accepted_at >= p."from" AND a.accepted_at < p."asOf"
        ), decisions AS (
          SELECT CASE WHEN GROUPING(method) = 0 THEN 'method'
            WHEN GROUPING(policy) = 0 THEN 'policy' ELSE 'overview' END AS kind,
            coalesce(method, policy) AS label,
            count(*)::int AS accepted,
            count(*) FILTER (WHERE status = 'COMPLETED' AND decision = 'APPROVE')::int AS approved,
            count(*) FILTER (WHERE status = 'COMPLETED' AND decision = 'DECLINE')::int AS declined,
            count(*) FILTER (WHERE queue IS NOT NULL)::int AS "enteredReview",
            count(*) FILTER (WHERE status = 'AWAITING_REVIEW')::int AS "awaitingReview",
            count(*) FILTER (WHERE status IS NULL)::int AS "awaitingDecision",
            count(*) FILTER (WHERE status = 'ERROR')::int AS errors,
            count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled,
            count(*) FILTER (WHERE first_decision_ms >= 0)::int AS "decisionSamples",
            round(percentile_cont(0.95) WITHIN GROUP (ORDER BY first_decision_ms)
              FILTER (WHERE first_decision_ms >= 0)) AS "firstDecisionP95Ms"
          FROM cohort GROUP BY GROUPING SETS ((), (method), (policy))
        ), providers AS (
          SELECT attempt.provider,
            count(*) FILTER (WHERE NOT attempt.circuit_open)::int AS calls,
            count(*) FILTER (WHERE NOT attempt.circuit_open AND attempt.status <> 'OK')::int AS failures,
            count(*) FILTER (WHERE attempt.circuit_open)::int AS "circuitOpen",
            round(percentile_cont(0.95) WITHIN GROUP (ORDER BY attempt.elapsed_ms)
              FILTER (WHERE NOT attempt.circuit_open)) AS "p95Ms"
          FROM cohort JOIN public.assessment_provider_attempt attempt USING (assessment_id)
          GROUP BY attempt.provider
        ), queues AS (
          SELECT c.queue,
            count(*) FILTER (WHERE c.review_state IN ('OPEN', 'CLAIMED'))::int AS backlog,
            count(*) FILTER (WHERE c.review_state IN ('OPEN', 'CLAIMED') AND c.sla_at <= p."asOf")::int AS overdue,
            count(*) FILTER (WHERE c.review_state = 'RESOLVED')::int AS resolved,
            count(resolution.occurred_at)::int AS "slaSamples",
            count(*) FILTER (WHERE resolution.occurred_at <= c.sla_at)::int AS "withinSla"
          FROM cohort c CROSS JOIN period p
          LEFT JOIN LATERAL (
            SELECT action.occurred_at FROM public.review_action action
            WHERE c.review_state = 'RESOLVED' AND action.assessment_id = c.assessment_id
              AND action.action = 'RESOLVED'
            ORDER BY action.position DESC LIMIT 1
          ) resolution ON true
          WHERE c.queue IS NOT NULL
          GROUP BY c.queue
        ), top_policies AS (
          SELECT * FROM decisions WHERE kind = 'policy'
          ORDER BY accepted DESC, label NULLS LAST LIMIT 50
        )
        SELECT p.*,
          (SELECT to_jsonb(d) - 'kind' - 'label' FROM decisions d WHERE kind = 'overview') AS overview,
          coalesce((SELECT jsonb_agg(to_jsonb(d) - 'kind' ORDER BY label)
            FROM decisions d WHERE kind = 'method'), '[]') AS "byMethod",
          coalesce((SELECT jsonb_agg(to_jsonb(d) - 'kind' ORDER BY accepted DESC, label NULLS LAST)
            FROM top_policies d), '[]') AS "byPolicy",
          (SELECT count(*)::int FROM decisions WHERE kind = 'policy') - (SELECT count(*)::int FROM top_policies)
            AS "omittedPolicies",
          coalesce((SELECT jsonb_agg(to_jsonb(pr) ORDER BY provider) FROM providers pr), '[]') AS providers,
          coalesce((SELECT jsonb_agg(to_jsonb(q) ORDER BY queue) FROM queues q), '[]') AS queues
        FROM period p
        `,
        [
          days,
          identity.tenant_id,
          identity.integration_id,
          identity.session_id,
        ],
      );
      if (!snapshot) throw new Error("Operations report unavailable");
      return { ...snapshot, days };
    });
}

export type OperationsAnalytics = ReturnType<typeof createOperationsAnalytics>;
