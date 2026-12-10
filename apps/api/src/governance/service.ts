import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Knex } from "knex";
import { AssessmentProblem, isRecord, uuid } from "../assessments/input";
import { withTenantTransaction } from "../persistence/tenant-context";
import {
  digest,
  policyDefinition,
  policyDiff,
  proof,
  type PolicyDefinition,
} from "./definition";

export const policyRoles = [
  "policy-author",
  "policy-approver",
  "policy-publisher",
] as const;
type Role = (typeof policyRoles)[number];
type Actor = { tenantId: string; subject: string; roles: readonly string[] };
type Draft = { baseActivationId: string; justification: string } & (
  | { kind: "PUBLISH"; definition: unknown }
  | { kind: "ROLLBACK"; targetVersion: string }
);
type Command = { digest: string } & (
  | { action: "edit"; definition: unknown; justification: string }
  | { action: "submit"; tests: unknown }
  | { action: "approve"; justification: string }
  | { action: "reject"; justification: string }
  | { action: "publish"; expectedActivationId: string; justification: string }
);
type Change = {
  tenant_id: string;
  id: string;
  kind: Draft["kind"];
  state: "DRAFT" | "PENDING_APPROVAL" | "APPROVED" | "REJECTED" | "PUBLISHED";
  base_activation_id: string;
  target_version: string | null;
  definition: unknown;
  digest: string;
  justification: string;
  author_subject: string;
  reviewer_subject: string | null;
  approved_digest: string | null;
  test_evidence: unknown;
  created_at: Date;
};
type Active = { activationId: string; version: string; definition: unknown };
type AuditAction = "CREATED" | "EDITED" | "SUBMITTED" | "APPROVED" | "REJECTED";

export type PolicyDraft = Draft;
export type PolicyCommand = Command;

function unavailable() {
  return new AssessmentProblem(503, "POLICY_UNAVAILABLE");
}
function notFound() {
  return new AssessmentProblem(404, "POLICY_NOT_FOUND");
}
function forbidden() {
  return new AssessmentProblem(403, "POLICY_FORBIDDEN");
}
function stale() {
  return new AssessmentProblem(409, "POLICY_CHANGE_CONFLICT");
}
function separation() {
  return new AssessmentProblem(403, "POLICY_SEPARATION_REQUIRED");
}

export function createPolicyAuthorization(file: string) {
  if (!isAbsolute(file))
    throw new Error("Policy grant registry must be an absolute path");
  return async (subject: string, roles: readonly string[]): Promise<Actor> => {
    let data: unknown;
    try {
      data = JSON.parse(await readFile(file, "utf8"));
    } catch {
      throw unavailable();
    }
    if (!Array.isArray(data)) throw unavailable();
    const entries = data.filter(
      (entry: unknown) => isRecord(entry) && entry.subject === subject,
    );
    if (!entries.length) throw forbidden();
    const tenant = entries[0]?.tenantId;
    if (
      entries.length !== 1 ||
      typeof tenant !== "string" ||
      !uuid.test(tenant)
    )
      throw unavailable();
    return { tenantId: tenant.toLowerCase(), subject, roles };
  };
}

function requireRole(actor: Actor, role: Role) {
  if (!actor.roles.includes(role)) throw forbidden();
}

function summary(row: Change, actor: Actor) {
  return {
    id: row.id,
    kind: row.kind,
    state: row.state,
    baseActivationId: row.base_activation_id,
    targetVersion: row.target_version,
    digest: row.digest,
    justification: row.justification,
    createdAt: row.created_at,
    mayEdit:
      row.state === "DRAFT" &&
      row.author_subject === actor.subject &&
      actor.roles.includes("policy-author"),
    mayReview:
      row.state === "PENDING_APPROVAL" &&
      row.author_subject !== actor.subject &&
      actor.roles.includes("policy-approver"),
    mayPublish:
      row.state === "APPROVED" &&
      row.author_subject !== actor.subject &&
      row.reviewer_subject !== actor.subject &&
      actor.roles.includes("policy-publisher"),
  };
}

function changes(trx: Knex.Transaction, actor: Actor) {
  return trx<Change>("public.policy_change").where({
    tenant_id: actor.tenantId,
  });
}

async function active(trx: Knex.Transaction, actor: Actor): Promise<Active> {
  const row = await trx("public.assessment_policy_active as a")
    .join("public.assessment_policy_revision as r", function () {
      this.on("a.tenant_id", "=", "r.tenant_id").on(
        "a.version",
        "=",
        "r.version",
      );
    })
    .where("a.tenant_id", actor.tenantId)
    .first<Active>(
      "a.activation_id as activationId",
      "a.version",
      "r.definition",
    );
  if (!row) throw unavailable();
  return row;
}

async function baseDefinition(trx: Knex.Transaction, actor: Actor, id: string) {
  const row = await trx("public.policy_activation as a")
    .join("public.assessment_policy_revision as r", function () {
      this.on("a.tenant_id", "=", "r.tenant_id").on(
        "a.version",
        "=",
        "r.version",
      );
    })
    .where({ "a.tenant_id": actor.tenantId, "a.id": id })
    .first<{ definition: unknown; version: string }>(
      "r.definition",
      "r.version",
    );
  if (!row) throw notFound();
  return { ...row, definition: policyDefinition(row.definition) };
}

function audit(
  trx: Knex.Transaction,
  actor: Actor,
  id: string,
  action: AuditAction,
  justification: string,
  hash: string,
) {
  return trx("public.policy_change_audit").insert({
    tenant_id: actor.tenantId,
    change_id: id,
    action,
    actor_subject: actor.subject,
    justification,
    digest: hash,
  });
}

async function publish(
  trx: Knex.Transaction,
  actor: Actor,
  id: string,
  command: Extract<Command, { action: "publish" }>,
) {
  requireRole(actor, "policy-publisher");
  try {
    const {
      rows: [row],
    } = await trx.raw<{ rows: [{ activationId: string }] }>(
      'SELECT public.activate_assessment_policy(?, ?, ?, ?, ?, ?) AS "activationId"',
      [
        actor.tenantId,
        id,
        actor.subject,
        command.expectedActivationId,
        command.digest,
        command.justification,
      ],
    );
    return { activationId: row.activationId };
  } catch (error) {
    if (!isRecord(error)) throw error;
    switch (error.code) {
      case "P0403":
        throw forbidden();
      case "P0404":
        throw notFound();
      case "P0423":
        throw separation();
      case "P0412":
        throw new AssessmentProblem(409, "POLICY_ACTIVATION_CONFLICT");
      case "P0409":
        throw stale();
      default:
        throw error;
    }
  }
}

export function createPolicyGovernance(db: Knex) {
  return {
    list(actor: Actor) {
      return withTenantTransaction(db, actor.tenantId, async (trx) => {
        const current = await active(trx, actor);
        const available = await trx("public.assessment_policy_revision")
          .where({ tenant_id: actor.tenantId })
          .orderBy([{ column: "published_at", order: "desc" }, "version"])
          .limit(100)
          .pluck<string[]>("version");
        const items = await changes(trx, actor)
          .orderBy([{ column: "created_at", order: "desc" }, "id"])
          .limit(50);
        return {
          active: current,
          versions: available,
          changes: items.map((row) => summary(row, actor)),
        };
      });
    },
    detail(actor: Actor, id: string) {
      return withTenantTransaction(db, actor.tenantId, async (trx) => {
        const row = await changes(trx, actor).where({ id }).first();
        if (!row) throw notFound();
        const base = await baseDefinition(trx, actor, row.base_activation_id);
        const definition = policyDefinition(row.definition);
        const history = await trx("public.policy_change_audit")
          .where({ tenant_id: actor.tenantId, change_id: id })
          .orderBy("position", "desc")
          .limit(50)
          .select(
            "action",
            "actor_subject as actor",
            "justification",
            "occurred_at as at",
            "digest",
          );
        const activation = await trx("public.policy_activation")
          .where({ tenant_id: actor.tenantId, change_id: id })
          .first("id", "version", "activated_at as at");
        return {
          ...summary(row, actor),
          baseVersion: base.version,
          definition,
          diff: policyDiff(base.definition, definition),
          tests: row.test_evidence,
          history,
          activation: activation ?? null,
        };
      });
    },
    draft(actor: Actor, draft: Draft) {
      requireRole(actor, "policy-author");
      return withTenantTransaction(db, actor.tenantId, async (trx) => {
        const current = await active(trx, actor);
        if (current.activationId !== draft.baseActivationId)
          throw new AssessmentProblem(409, "POLICY_ACTIVATION_CONFLICT");
        let definition: PolicyDefinition;
        if (draft.kind === "ROLLBACK") {
          if (draft.targetVersion === current.version) throw stale();
          const target = await trx("public.assessment_policy_revision")
            .where({ tenant_id: actor.tenantId, version: draft.targetVersion })
            .first("definition");
          if (!target) throw notFound();
          definition = policyDefinition(target.definition);
        } else {
          definition = policyDefinition(draft.definition);
        }
        const hash = digest(definition);
        const [row] = await changes(trx, actor)
          .insert({
            tenant_id: actor.tenantId,
            kind: draft.kind,
            base_activation_id: draft.baseActivationId,
            target_version:
              draft.kind === "ROLLBACK" ? draft.targetVersion : null,
            definition,
            digest: hash,
            justification: draft.justification,
            author_subject: actor.subject,
          })
          .returning<Change[]>("*");
        if (!row) throw unavailable();
        await audit(trx, actor, row.id, "CREATED", draft.justification, hash);
        return summary(row, actor);
      });
    },
    change(actor: Actor, id: string, command: Command) {
      return withTenantTransaction(db, actor.tenantId, async (trx) => {
        if (command.action === "publish")
          return publish(trx, actor, id, command);
        const byId = changes(trx, actor).where({ id });
        const row = await byId.clone().forUpdate().first();
        if (!row) throw notFound();

        if (command.action === "approve" || command.action === "reject") {
          requireRole(actor, "policy-approver");
          if (actor.subject === row.author_subject) throw separation();
          if (row.state !== "PENDING_APPROVAL" || row.digest !== command.digest)
            throw stale();
          const state = command.action === "approve" ? "APPROVED" : "REJECTED";
          await byId.update({
            state,
            reviewer_subject: actor.subject,
            approved_digest: state === "APPROVED" ? row.digest : null,
          });
          await audit(trx, actor, id, state, command.justification, row.digest);
          return { id, state };
        }

        requireRole(actor, "policy-author");
        if (actor.subject !== row.author_subject) throw forbidden();
        if (row.state !== "DRAFT" || row.digest !== command.digest)
          throw stale();
        if (command.action === "edit") {
          if (row.kind !== "PUBLISH") throw stale();
          const definition = policyDefinition(command.definition);
          const hash = digest(definition);
          await byId.update({
            definition,
            digest: hash,
            justification: command.justification,
          });
          await audit(trx, actor, id, "EDITED", command.justification, hash);
          return { id, state: row.state, digest: hash };
        }

        const definition = policyDefinition(row.definition);
        const base = await baseDefinition(trx, actor, row.base_activation_id);
        if (
          !policyDiff(base.definition, definition).length &&
          row.kind === "PUBLISH"
        )
          throw stale();
        const testEvidence = proof(definition, command.tests);
        await byId.update({
          state: "PENDING_APPROVAL",
          test_evidence: testEvidence,
        });
        await audit(trx, actor, id, "SUBMITTED", row.justification, row.digest);
        return { id, state: "PENDING_APPROVAL" };
      });
    },
  };
}

export type PolicyGovernance = ReturnType<typeof createPolicyGovernance>;
