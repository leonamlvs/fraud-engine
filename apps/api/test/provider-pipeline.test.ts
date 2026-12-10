import { afterEach, expect, test, vi } from "vitest";
import { evaluateSnapshot } from "../src/assessments/evaluation";
import {
  demoTenants,
  initialPolicy,
  pipelineVersion,
} from "../src/assessments/policy-v1";
import {
  providerPipelineVersion,
  providerPolicy,
} from "../src/assessments/policy-v2";
import type { ProviderConcurrency } from "../src/assessments/providers";
import type { Snapshot } from "../src/assessments/store";
import { assessmentLimits } from "../src/persistence/assessment-work";

function snapshot(
  concurrency: ProviderConcurrency,
  customerRef = "synthetic-bureau-adverse",
): Snapshot {
  return {
    assessment_id: "e5c011c4-57de-4ede-93dc-77dcc37f3a02",
    request_id: "synthetic-request",
    external_order_id: "synthetic-order",
    order_version: "1",
    tenant_id: demoTenants.a,
    session_id: "00000000-0000-0000-0000-000000000000",
    generation: "0",
    orders_last_hour: "1",
    pipeline_version: providerPipelineVersion,
    provider_concurrency: concurrency,
    policy_version: providerPolicy.version,
    policy_definition: providerPolicy.definition,
    traceparent: null,
    payload: {
      schemaVersion: 1,
      requestId: "synthetic-request",
      externalOrderId: "synthetic-order",
      orderVersion: 1,
      currency: "BRL",
      totalMinor: 1500,
      customerRef,
      payments: [
        {
          paymentId: "synthetic-payment",
          method: "CARD",
          amountMinor: 1500,
          instrumentRef: "synthetic-risk-blocked",
        },
      ],
      context: { deviceRef: "synthetic-device-01" },
    },
  };
}

afterEach(() => vi.useRealTimers());

test("provider limits 1, 2 and 4 preserve decisions and inputs with the same budget", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  async function run(concurrency: ProviderConcurrency, customerRef?: string) {
    const start = performance.now();
    const canStart = vi.fn(async () => true);
    const result = evaluateSnapshot(snapshot(concurrency, customerRef), {
      expiresAt: start + assessmentLimits.evaluationMs,
      signal: new AbortController().signal,
      attempt: 1,
      canStart,
    });
    await vi.runAllTimersAsync();
    return {
      result: await result,
      duration: performance.now() - start,
      batches: canStart.mock.calls.length,
    };
  }
  const sequential = await run(1);
  const bounded = await run(2);
  const widest = await run(4);
  expect(sequential.result).toEqual(bounded.result);
  expect(sequential.result).toEqual(widest.result);
  expect(sequential.result.outcome).toMatchObject({
    status: "COMPLETED",
    decision: "DECLINE",
    score: 100,
    explanation: {
      reasons: [
        { id: "bureau-risk", reason: "BUREAU_RISK" },
        { id: "payment-risk", reason: "PAYMENT_RISK" },
      ],
    },
  });
  expect([sequential.batches, bounded.batches, widest.batches]).toEqual([
    3, 2, 1,
  ]);
  expect([sequential.duration, bounded.duration, widest.duration]).toEqual([
    120, 95, 55,
  ]);

  const failure = "synthetic-bureau-rate-limited";
  const refused = (await run(1, failure)).result;
  expect((await run(2, failure)).result).toEqual(refused);
  expect((await run(4, failure)).result).toEqual(refused);
  expect(refused).toMatchObject({
    retryAfterMs: 60_000,
    outcome: { status: "ERROR", decision: null },
  });
});

test("a lost execution fence stops later providers and prevents automatic approval", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const canStart = vi.fn(async () => false).mockResolvedValueOnce(true);
  const result = evaluateSnapshot(snapshot(1), {
    expiresAt: performance.now() + assessmentLimits.evaluationMs,
    signal: new AbortController().signal,
    attempt: 1,
    canStart,
  });
  await vi.runAllTimersAsync();
  const { outcome, providers } = await result;
  expect(outcome).toMatchObject({
    status: "ERROR",
    decision: null,
    explanation: { error: "PROVIDER_BUDGET_EXHAUSTED" },
  });
  expect(providers.map(({ provider }) => provider)).toEqual(["device"]);
});

test("legacy snapshots use the original policy and synchronous device semantics", async () => {
  const current = snapshot(2);
  const canStart = vi.fn(async () => true);
  const { outcome, providers } = await evaluateSnapshot(
    {
      ...current,
      pipeline_version: pipelineVersion,
      policy_version: initialPolicy.version,
      policy_definition: initialPolicy.definition,
    },
    {
      expiresAt: performance.now() + assessmentLimits.evaluationMs,
      signal: new AbortController().signal,
      attempt: 1,
      canStart,
    },
  );
  expect(outcome).toMatchObject({ status: "COMPLETED", decision: "APPROVE" });
  expect(providers).toEqual([]);
  expect(canStart).not.toHaveBeenCalled();
});
