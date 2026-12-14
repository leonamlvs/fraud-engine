import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { Knex } from "knex";
import {
  AssessmentProblem,
  invalid,
  isRecord,
  uuid,
} from "../assessments/input";
import type { AssessmentStore } from "../assessments/store";
import { initialPolicy } from "../assessments/policy-v1";
import { providerPolicy } from "../assessments/policy-v2";
import {
  type DemoGeneration,
  withReadyDemoGeneration,
} from "../persistence/demo-session";
import type { IntegrationScope } from "../persistence/integration-scope";
import { withTenantTransaction } from "../persistence/tenant-context";
import { serviceContext, type AuthorizeService } from "../service-auth";
import { compareSyntheticPolicies } from "../simulations/compare";
import { runGovernanceFixture } from "./policy-governance";
import { exerciseDisputeFeedback } from "./dispute-feedback";

const phases = { prepare: 1, seed: 2, activate: 3 } as const;
const sentinel = "00000000-0000-0000-0000-000000000000";

function sessionKey(value: string) {
  if (!uuid.test(value) || value === sentinel) throw invalid();
  return value.toLowerCase();
}

function requireSuccess(status: number) {
  if (status !== 200)
    throw new AssessmentProblem(
      status,
      (
        {
          403: "DEMO_AUTHORIZATION_FAILED",
          404: "DEMO_SESSION_NOT_FOUND",
          409: "DEMO_RESET_CONFLICT",
          410: "DEMO_SESSION_EXPIRED",
        } as Record<number, string>
      )[status] ?? "DEMO_UNAVAILABLE",
    );
}

export function createCoordinatedDemo(
  db: Knex,
  authorize: AuthorizeService,
  assessments: AssessmentStore,
) {
  async function identity(headers: IncomingHttpHeaders) {
    const result = await serviceContext(authorize, headers);
    if (result.status !== 200)
      throw new AssessmentProblem(result.status, "DEMO_AUTHORIZATION_FAILED");
    const { integrationId, tenantId } = result.body;
    const owner = createHash("sha256")
      .update(
        JSON.stringify([
          integrationId,
          result.identity.clientId,
          result.identity.subject,
        ]),
      )
      .digest("hex");
    return { integrationId, tenantId, owner };
  }

  return {
    assessments,
    async exerciseDispute(
      scope: IntegrationScope & { demo: NonNullable<IntegrationScope["demo"]> },
      input: unknown,
    ) {
      return {
        sessionId: scope.demo.sessionId,
        generation: scope.demo.generation,
        ...(await exerciseDisputeFeedback(db, assessments, scope, input)),
      };
    },
    async exerciseGovernance(scope: DemoGeneration, input: unknown) {
      if (!isRecord(input) || Object.keys(input).length !== 0) throw invalid();
      return {
        sessionId: scope.sessionId,
        generation: scope.generation,
        ...(await runGovernanceFixture(db, scope)),
      };
    },
    async comparePolicies(scope: DemoGeneration, input: unknown) {
      const review = providerPolicy.definition.thresholds.review;
      if (
        !isRecord(input) ||
        Object.keys(input).length !== 1 ||
        typeof input.declineThreshold !== "number" ||
        !Number.isInteger(input.declineThreshold) ||
        input.declineThreshold <= review ||
        input.declineThreshold > 100
      )
        throw invalid();
      await withReadyDemoGeneration(db, scope, async () => {});
      const comparison = compareSyntheticPolicies(
        initialPolicy,
        {
          ...providerPolicy,
          definition: {
            ...providerPolicy.definition,
            thresholds: { review, decline: input.declineThreshold },
          },
        },
        { size: 1000 },
      );
      await withReadyDemoGeneration(db, scope, async () => {});
      const summarize = (policy: typeof comparison.a) => ({
        version: policy.version,
        counts: policy.counts,
        confusionMatrix: policy.confusionMatrix,
        scoreDistribution: policy.scoreDistribution,
        reasons: policy.reasons,
      });
      return {
        sessionId: scope.sessionId,
        generation: scope.generation,
        declineThreshold: input.declineThreshold,
        dataset: comparison.dataset,
        a: summarize(comparison.a),
        b: summarize(comparison.b),
      };
    },
    async expire(headers: IncomingHttpHeaders, rawSession: string) {
      const { tenantId, owner } = await identity(headers);
      const sessionId = sessionKey(rawSession);
      const status = await withTenantTransaction(db, tenantId, async (trx) => {
        const {
          rows: [result],
        } = await trx.raw<{ rows: [{ status: number }] }>(
          "SELECT public.expire_coordinated_demo_session(?, ?, ?) AS status",
          [tenantId, sessionId, owner],
        );
        return result.status;
      });
      requireSuccess(status);
      return { sessionId, state: "EXPIRED" };
    },
    async phase(
      headers: IncomingHttpHeaders,
      rawSession: string,
      phase: string,
      input: unknown,
    ) {
      const { tenantId, owner } = await identity(headers);
      const sessionId = sessionKey(rawSession);
      if (
        !Object.hasOwn(phases, phase) ||
        !isRecord(input) ||
        Object.keys(input).length !== 3
      )
        throw invalid();
      const { resetId, generation, expiresAt } = input;
      if (
        typeof resetId !== "string" ||
        !uuid.test(resetId) ||
        typeof generation !== "number" ||
        !Number.isSafeInteger(generation) ||
        generation < 1 ||
        typeof expiresAt !== "string" ||
        !Number.isFinite(Date.parse(expiresAt)) ||
        new Date(expiresAt).toISOString() !== expiresAt
      )
        throw invalid();
      const status = await withTenantTransaction(db, tenantId, async (trx) => {
        const {
          rows: [result],
        } = await trx.raw<{ rows: [{ status: number }] }>(
          "SELECT public.coordinate_demo_reset(?, ?, ?, ?, ?, ?, ?) AS status",
          [
            tenantId,
            sessionId,
            owner,
            resetId,
            generation,
            expiresAt,
            phases[phase as keyof typeof phases],
          ],
        );
        return result.status;
      }).catch((error: unknown) => {
        if (isRecord(error) && error.code === "P0004") return 410;
        throw error;
      });
      requireSuccess(status);
      return { sessionId, resetId: resetId.toLowerCase(), generation, phase };
    },
    async scope(
      headers: IncomingHttpHeaders,
      rawSession: string,
      rawGeneration: string,
    ) {
      const { tenantId, integrationId, owner } = await identity(headers);
      const sessionId = sessionKey(rawSession);
      const generation = Number(rawGeneration);
      if (
        !/^[1-9]\d{0,15}$/.test(rawGeneration) ||
        !Number.isSafeInteger(generation)
      )
        throw invalid();
      const owned = await withTenantTransaction(db, tenantId, async (trx) => {
        const {
          rows: [result],
        } = await trx.raw<{ rows: [{ owned: boolean }] }>(
          "SELECT public.owns_coordinated_demo(?, ?, ?) AS owned",
          [tenantId, sessionId, owner],
        );
        return result.owned;
      });
      if (!owned) throw new AssessmentProblem(404, "DEMO_SESSION_NOT_FOUND");
      return { tenantId, integrationId, demo: { sessionId, generation } };
    },
  };
}
