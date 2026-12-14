import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { AssessmentProblem } from "../assessments/input";
import { providerPolicy } from "../assessments/policy-v2";
import { createAssessmentStore } from "../assessments/store";
import { digest, policyDefinition } from "../governance/definition";
import { createPolicyGovernance } from "../governance/service";
import {
  withReadyDemoGeneration,
  type DemoGeneration,
} from "../persistence/demo-session";
import { governanceFixtureTenant } from "./governance-fixture";

const scope = {
  tenantId: governanceFixtureTenant,
  integrationId: "synthetic-d08",
  demo: null,
};
const author = { ...scope, subject: "author", roles: ["policy-author"] };
const approver = { ...scope, subject: "approver", roles: ["policy-approver"] };
const publisher = {
  ...scope,
  subject: "publisher",
  roles: ["policy-publisher"],
};
const justification = "Synthetic decline threshold change";

async function exercise(trx: Knex.Transaction) {
  const governance = createPolicyGovernance(trx);
  const assessments = createAssessmentStore(trx);
  const { active } = await governance.list(author);
  const base = policyDefinition(active.definition);
  if (
    active.version !== providerPolicy.version ||
    digest(base) !== digest(policyDefinition(providerPolicy.definition))
  )
    throw new Error("Unexpected governance fixture policy");

  async function accept() {
    const id = randomUUID();
    const request = await assessments.create(scope, id, {
      schemaVersion: 1,
      requestId: id,
      externalOrderId: id,
      orderVersion: 1,
      customerRef: "synthetic-d08",
      totalMinor: 1200,
      currency: "BRL",
      payments: [{ paymentId: "pix-01", method: "PIX", amountMinor: 1200 }],
      context: { deviceRef: "synthetic-device-01" },
    });
    return request.assessmentId;
  }

  const before = await accept();
  const draft = await governance.draft(author, {
    kind: "PUBLISH",
    baseActivationId: active.activationId,
    definition: base,
    justification,
  });
  const proposed = {
    ...base,
    thresholds: { ...base.thresholds, decline: 85 },
  };
  await governance.change(author, draft.id, {
    action: "edit",
    digest: draft.digest,
    definition: proposed,
    justification,
  });
  const proposedDigest = digest(proposed);
  await governance.change(author, draft.id, {
    action: "submit",
    digest: proposedDigest,
    tests: [
      {
        name: "baseline",
        signals: Object.fromEntries(
          base.requiredSignals.map((name) => [name, 0]),
        ),
        expected: "APPROVE",
      },
    ],
  });
  const approval = {
    action: "approve",
    digest: proposedDigest,
    justification,
  } as const;
  let selfApprovalStatus = 200;
  try {
    await governance.change(
      { ...author, roles: approver.roles },
      draft.id,
      approval,
    );
  } catch (error) {
    if (
      !(error instanceof AssessmentProblem) ||
      error.code !== "POLICY_SEPARATION_REQUIRED"
    )
      throw error;
    selfApprovalStatus = error.status;
  }
  await governance.change(approver, draft.id, approval);
  const published = await governance.change(publisher, draft.id, {
    action: "publish",
    expectedActivationId: active.activationId,
    digest: proposedDigest,
    justification,
  });
  if (!("activationId" in published)) throw new Error("Missing activation");
  const after = await accept();
  const pending = (await assessments.read(scope, { id: before }))?.status;
  const detail = await governance.detail(publisher, draft.id);
  const pinned = await trx("public.assessment_snapshot")
    .where({ tenant_id: scope.tenantId, integration_id: scope.integrationId })
    .whereIn("assessment_id", [before, after])
    .pluck<string[]>("policy_version")
    .orderByRaw("CASE WHEN assessment_id = ? THEN 0 ELSE 1 END", [before]);
  return {
    selfApprovalStatus,
    diff: detail.diff,
    pinned: { pending, before: pinned[0], after: pinned[1] },
    publishedVersion:
      detail.activation?.id === published.activationId
        ? detail.activation.version
        : null,
    history: detail.history
      .reverse()
      .map(({ action, actor, at }) => ({ action, actor, at })),
  };
}

export function runGovernanceFixture(db: Knex, generation: DemoGeneration) {
  return withReadyDemoGeneration(db, generation, async (transaction) => {
    const discard = new Error("Discard synthetic governance writes");
    let evidence: Awaited<ReturnType<typeof exercise>> | undefined;
    try {
      await transaction.transaction(async (scenario) => {
        await scenario.raw("SET LOCAL lock_timeout = '1s'");
        evidence = await exercise(scenario);
        // Roll back the publication, assessments and messages before releasing the session fence.
        throw discard;
      });
    } catch (error) {
      if (error !== discard || !evidence) throw error;
      return evidence;
    }
    throw new Error("Governance fixture savepoint was not rolled back");
  });
}
