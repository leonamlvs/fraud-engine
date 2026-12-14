import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Knex } from "knex";
import {
  AssessmentProblem,
  invalid,
  isRecord,
  uuid,
} from "../assessments/input";
import type { AssessmentStore } from "../assessments/store";
import { parseFeedback } from "../feedback/input";
import { createFeedbackStore } from "../feedback/store";
import {
  withIntegrationTransaction,
  type IntegrationScope,
} from "../persistence/integration-scope";

type Decision = {
  status: string;
  decision: string | null;
  decision_version: number;
  decided_at: Date;
};

export async function exerciseDisputeFeedback(
  db: Knex,
  assessments: AssessmentStore,
  context: IntegrationScope,
  input: unknown,
) {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 1 ||
    typeof input.runId !== "string" ||
    !uuid.test(input.runId)
  )
    throw invalid();
  const runId = input.runId.toLowerCase();
  const integrationId =
    "d11-" +
    createHash("sha256")
      .update(JSON.stringify([context.integrationId, runId]))
      .digest("hex");
  const scope = { ...context, integrationId };
  const paymentId = "synthetic-pix-d11";
  const amountMinor = 1200;
  const request = await assessments.create(scope, runId, {
    schemaVersion: 1,
    requestId: runId,
    externalOrderId: runId,
    orderVersion: 1,
    customerRef: "synthetic-d11",
    totalMinor: amountMinor,
    currency: "BRL",
    payments: [{ paymentId, method: "PIX", amountMinor }],
    context: { deviceRef: "synthetic-device-01" },
  });
  return withIntegrationTransaction(db, scope, async (trx) => {
    const decision = () =>
      trx<Decision>("public.assessment_result")
        .where("assessment_id", request.assessmentId)
        .first();
    const original = await decision();
    if (!original) return { state: "PENDING" } as const;
    if (original.status !== "COMPLETED" || original.decision !== "APPROVE")
      throw new AssessmentProblem(409, "DEMO_DISPUTE_REQUIRES_APPROVAL");

    const store = createFeedbackStore(trx);
    // Stable synthetic observation times preserve causality and equivalent retries.
    const time = (offset: number) =>
      new Date(original.decided_at.getTime() + offset);
    const common = {
      assessmentId: request.assessmentId,
      externalFeedbackId: runId,
      paymentRef: paymentId,
      evidence: "SYNTHETIC_SIMULATOR",
      kind: "DISPUTE",
    };
    const dispute = {
      reason: "UNRECOGNIZED_TRANSACTION",
      amountMinor,
      currency: "BRL",
    };
    const record = (
      revision: number,
      status: "OPEN" | "LOST",
      label: "FRAUD" | null,
    ) =>
      store.record(
        scope,
        `${runId}:${revision}`,
        parseFeedback({
          ...common,
          revision,
          observedAt: time(revision + 1).toISOString(),
          label,
          dispute: { ...dispute, status },
        }),
      );
    await record(1, "OPEN", null);
    await record(2, "LOST", "FRAUD");
    const snapshots = [];
    for (const offset of [1, 2, 3]) {
      const report = await store.analytics(
        scope,
        { days: 1, maturityDays: 0 },
        time(offset),
      );
      snapshots.push({
        disputes: report.disputed,
        lostDisputes: report.lostDisputes,
        labeled: report.labeled,
        matureAssessments: report.matured,
        falseNegatives: report.confusionMatrix.fn,
      });
    }
    return {
      state: "COMPLETE" as const,
      assessmentId: request.assessmentId,
      decision: {
        value: original.decision,
        version: original.decision_version,
        unchanged: isDeepStrictEqual(original, await decision()),
      },
      snapshots,
    };
  });
}
