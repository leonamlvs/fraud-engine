import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Knex } from "knex";
import {
  AssessmentProblem,
  isIdentifier,
  isRecord,
  uuid,
} from "../assessments/input";
import {
  correlation,
  publishResult,
  type Acceptance,
} from "../assessments/store";
import {
  withIntegrationTransaction,
  type IntegrationScope,
  type IntegrationScopeColumns,
} from "../persistence/integration-scope";
import {
  cases,
  lockAssessmentDecision,
  reviewAction,
  type ReviewAction,
  type ReviewStatus,
} from "./persistence";

type Analyst = IntegrationScope & { subject: string };
type Case = {
  assessment_id: string;
  priority: number;
  state: ReviewStatus;
  opened_at: Date;
  sla_at: Date;
  owner_subject: string | null;
  lease_until: Date | null;
  fence: string;
  live: boolean;
  overdue: boolean;
  initial_evidence: Record<string, unknown>;
};
type SortFilter = "ACTIVE" | ReviewStatus | "ALL";
export type ReviewCommand =
  | { action: "claim" }
  | { action: "renew" | "release"; fence: number }
  | {
      action: "resolve";
      fence: number;
      decision: "APPROVE" | "DECLINE";
      justification: string;
    };

export function createReviewAuthorization(file: string) {
  if (!isAbsolute(file))
    throw new Error("Review grant registry must be an absolute path");
  return async (subject: string): Promise<Analyst> => {
    let data: unknown;
    try {
      data = JSON.parse(await readFile(file, "utf8"));
    } catch {
      throw new AssessmentProblem(503, "REVIEW_UNAVAILABLE");
    }
    if (!Array.isArray(data))
      throw new AssessmentProblem(503, "REVIEW_UNAVAILABLE");
    const entries = data.filter(
      (entry: unknown) => isRecord(entry) && entry.subject === subject,
    );
    if (!entries.length) throw new AssessmentProblem(403, "REVIEW_FORBIDDEN");
    const entry = entries[0] as Record<string, unknown>;
    if (
      entries.length !== 1 ||
      !isIdentifier(entry.integrationId) ||
      typeof entry.tenantId !== "string" ||
      !uuid.test(entry.tenantId)
    )
      throw new AssessmentProblem(503, "REVIEW_UNAVAILABLE");
    return {
      subject,
      tenantId: entry.tenantId.toLowerCase(),
      integrationId: entry.integrationId,
      demo: null,
    };
  };
}

function view(row: Case, subject: string) {
  const state = row.state === "CLAIMED" && !row.live ? "OPEN" : row.state;
  const owned = state === "CLAIMED" && row.owner_subject === subject;
  return {
    id: row.assessment_id,
    state,
    priority: row.priority,
    openedAt: row.opened_at,
    slaAt: row.sla_at,
    overdue: row.overdue,
    owned,
    leaseUntil: state === "CLAIMED" ? row.lease_until : null,
    ...(owned ? { fence: Number(row.fence) } : {}),
  };
}

function clocks(trx: Knex.Transaction) {
  return [
    trx.raw("COALESCE(lease_until > clock_timestamp(), false) AS live"),
    trx.raw(
      "state IN ('OPEN','CLAIMED') AND sla_at <= clock_timestamp() AS overdue",
    ),
  ];
}

function notFound() {
  return new AssessmentProblem(404, "REVIEW_NOT_FOUND");
}

function conflict() {
  return new AssessmentProblem(409, "REVIEW_LEASE_CONFLICT");
}

export function createReviewDesk(db: Knex) {
  async function read(
    trx: Knex.Transaction,
    scope: IntegrationScopeColumns,
    id: string,
  ) {
    const found = await cases(trx, scope)
      .where("assessment_id", id)
      .first<Case>("*", ...clocks(trx));
    if (!found) throw notFound();
    return found;
  }

  return {
    list(analyst: Analyst, filter: SortFilter, page: number) {
      return withIntegrationTransaction(db, analyst, async (trx, scope) => {
        const query = cases(trx, scope);
        if (filter === "ACTIVE") query.whereIn("state", ["OPEN", "CLAIMED"]);
        else if (filter === "OPEN")
          query.whereRaw(
            "(state = 'OPEN' OR (state = 'CLAIMED' AND lease_until <= clock_timestamp()))",
          );
        else if (filter === "CLAIMED")
          query
            .where("state", "CLAIMED")
            .whereRaw("lease_until > clock_timestamp()");
        else if (filter !== "ALL") query.where("state", filter);
        const perPage = 20;
        const ordered = await query
          .orderBy([
            { column: "priority", order: "desc" },
            "sla_at",
            "opened_at",
            "assessment_id",
          ])
          .offset((page - 1) * perPage)
          .limit(perPage + 1)
          .select<Case[]>("*", ...clocks(trx));
        return {
          data: ordered
            .slice(0, perPage)
            .map((row) => view(row, analyst.subject)),
          hasNext: ordered.length > perPage,
        };
      });
    },
    detail(analyst: Analyst, id: string) {
      return withIntegrationTransaction(db, analyst, async (trx, scope) => {
        const row = await read(trx, scope, id);
        const key = { ...scope, assessment_id: id };
        const assessment = await trx("public.assessment_acceptance as a")
          .leftJoin(
            "public.assessment_snapshot as s",
            "s.assessment_id",
            "a.assessment_id",
          )
          .where("a.assessment_id", id)
          .first<{
            external_order_id: string;
            order_version: string;
            payload: unknown;
          }>("a.external_order_id", "a.order_version", "s.payload");
        const snapshot = isRecord(assessment?.payload)
          ? assessment.payload
          : {};
        const payments = Array.isArray(snapshot.payments)
          ? snapshot.payments.filter(isRecord).map((payment) => ({
              method: payment.method,
              amountMinor: payment.amountMinor,
            }))
          : [];
        const history = await trx("public.review_action")
          .where(key)
          .orderBy("position", "desc")
          .limit(40)
          .select("action", "occurred_at", "decision", "justification");
        const result = await trx("public.assessment_result")
          .where(key)
          .first("decision", "decision_version");
        return {
          ...view(row, analyst.subject),
          orderId: assessment?.external_order_id ?? null,
          orderVersion: Number(assessment?.order_version),
          totalMinor: snapshot.totalMinor ?? null,
          payments,
          evidence: {
            score: row.priority,
            signals: row.initial_evidence.signals,
            reasons: row.initial_evidence.reasons,
            policyVersion: row.initial_evidence.policyVersion,
          },
          result,
          history,
        };
      });
    },
    change(analyst: Analyst, id: string, command: ReviewCommand) {
      return withIntegrationTransaction(db, analyst, async (trx, scope) => {
        if (command.action === "resolve") await lockAssessmentDecision(trx, id);
        const entry = cases(trx, scope).where("assessment_id", id);
        const locked = await entry.clone().forUpdate().first<Case>("*");
        if (!locked) throw notFound();
        // Evaluate the PostgreSQL clock after the lock is acquired, including when this writer waited.
        const row = await read(trx, scope, id);
        if (command.action === "claim") {
          if (
            row.state === "CLAIMED" &&
            row.live &&
            row.owner_subject === analyst.subject
          )
            return view(row, analyst.subject);
          if (row.state !== "OPEN" && !(row.state === "CLAIMED" && !row.live))
            throw conflict();
          let fence = Number(row.fence);
          if (row.state === "CLAIMED") {
            await reviewAction(trx, scope, id, "EXPIRED", ++fence);
          }
          await entry.update({
            state: "CLAIMED",
            fence: ++fence,
            owner_subject: analyst.subject,
            lease_until: trx.raw("clock_timestamp() + interval '5 minutes'"),
          });
          await reviewAction(trx, scope, id, "CLAIMED", fence, analyst.subject);
        } else {
          const claimed = entry
            .clone()
            .where({
              state: "CLAIMED",
              owner_subject: analyst.subject,
              fence: command.fence,
            })
            .whereRaw("lease_until > clock_timestamp()");
          const change: Record<string, unknown> =
            command.action === "renew"
              ? {
                  lease_until: trx.raw(
                    "clock_timestamp() + interval '5 minutes'",
                  ),
                }
              : {
                  state: command.action === "release" ? "OPEN" : "RESOLVED",
                  owner_subject: null,
                  lease_until: null,
                  fence: trx.raw("fence + 1"),
                };
          const [updated] = await claimed
            .update(change)
            .returning<{ fence: string }[]>("fence");
          if (!updated) throw conflict();
          const actions = {
            renew: "RENEWED",
            release: "RELEASED",
            resolve: "RESOLVED",
          } satisfies Record<string, ReviewAction>;
          if (command.action === "resolve") {
            const acceptance = await trx("public.assessment_acceptance")
              .where({ ...scope, assessment_id: id })
              .first<Acceptance>();
            if (!acceptance) throw notFound();
            await publishResult(
              trx,
              scope,
              correlation(acceptance),
              {
                status: "COMPLETED",
                decision: command.decision,
                score: row.priority,
                reason_codes: [
                  command.decision === "APPROVE"
                    ? "RISK_APPROVED"
                    : "RISK_DECLINED",
                ],
                explanation: { source: "MANUAL_REVIEW" },
              },
              undefined,
              undefined,
              2,
            );
          }
          await reviewAction(
            trx,
            scope,
            id,
            actions[command.action],
            Number(updated.fence),
            analyst.subject,
            command.action === "resolve"
              ? {
                  decision: command.decision,
                  justification: command.justification,
                }
              : undefined,
          );
        }
        return view(await read(trx, scope, id), analyst.subject);
      });
    },
  };
}

export type ReviewDesk = ReturnType<typeof createReviewDesk>;
