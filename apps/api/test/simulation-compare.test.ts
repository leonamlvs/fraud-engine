import { expect, test, vi } from "vitest";
import * as policy from "../src/assessments/policy";
import { initialPolicy } from "../src/assessments/policy-v1";
import { providerPolicy } from "../src/assessments/policy-v2";
import { compareSyntheticPolicies } from "../src/simulations/compare";
import { createSyntheticDataset } from "../src/simulations/dataset";

test("a seeded comparison is reproducible and accounts for every case in each revision", () => {
  const options = { seed: 42, size: 1000 };
  const result = compareSyntheticPolicies(
    initialPolicy,
    providerPolicy,
    options,
  );
  expect(result).toEqual(
    compareSyntheticPolicies(initialPolicy, providerPolicy, options),
  );
  expect(result.dataset).toEqual({
    version: "synthetic-dataset-v1",
    seed: 42,
    asOf: "2026-01-01T00:00:00.000Z",
    size: 1000,
  });
  expect(result.a.version).toBe(initialPolicy.version);
  expect(result.b.version).toBe(providerPolicy.version);
  expect(result.a.counts).not.toEqual(result.b.counts);
  for (const { counts } of [result.a, result.b]) {
    const { APPROVE, REVIEW, DECLINE } = counts;
    expect(Math.min(APPROVE, REVIEW, DECLINE)).toBeGreaterThan(0);
    expect(APPROVE + REVIEW + DECLINE).toBe(options.size);
  }
  for (const { scoreDistribution, reasons } of [result.a, result.b]) {
    expect(scoreDistribution).toHaveLength(10);
    expect(scoreDistribution.reduce((total, bin) => total + bin.FRAUD, 0)).toBe(
      226,
    );
    expect(
      scoreDistribution.reduce((total, bin) => total + bin.LEGITIMATE, 0),
    ).toBe(774);
    expect(reasons).toContainEqual(
      expect.objectContaining({
        id: "velocity-review",
        reason: "HIGH_VELOCITY",
      }),
    );
  }
  const swapped = compareSyntheticPolicies(
    providerPolicy,
    initialPolicy,
    options,
  );
  expect(swapped).toEqual({ ...result, a: result.b, b: result.a });
});

test("both policies receive the same signals in sequence with no ground truth", () => {
  const seed = 43;
  const size = 10;
  const { inputs } = createSyntheticDataset(seed, size);
  const evaluate = vi.spyOn(policy, "evaluate");
  try {
    compareSyntheticPolicies(initialPolicy, providerPolicy, { seed, size });
    const a = policy.parsePolicy(initialPolicy.definition);
    const b = policy.parsePolicy(providerPolicy.definition);
    expect(evaluate.mock.calls).toEqual(
      inputs.flatMap((signals) => [
        [a, signals],
        [b, signals],
      ]),
    );
  } finally {
    evaluate.mockRestore();
  }
});

test("binary metrics use labeled approvals and declines and report coverage separately", () => {
  const { a, b } = compareSyntheticPolicies(initialPolicy, providerPolicy, {
    size: 1000,
  });
  expect(a.confusionMatrix).toEqual({ tp: 92, fp: 133, tn: 356, fn: 30 });
  expect(b.confusionMatrix).toEqual({ tp: 175, fp: 310, tn: 302, fn: 20 });
  expect(a.metrics).toEqual({
    falsePositiveRate: { denominator: 489, value: 133 / 489 },
    falseNegativeRate: { denominator: 122, value: 30 / 122 },
    precision: { denominator: 225, value: 92 / 225 },
    recall: { denominator: 122, value: 92 / 122 },
    reviewRate: { denominator: 1000, value: 0.389 },
    binaryCoverage: { denominator: 1000, value: 0.611 },
  });
});

test("metrics without a denominator are null while valid zeros stay numeric", () => {
  const reviewRule = {
    id: "always-review",
    when: { op: "gte", field: "features.ordersLastHour", value: 0 },
    score: 0,
    action: "REVIEW",
    reason: "SYNTHETIC_REVIEW",
  };
  const reviewPolicy = { ...initialPolicy.definition, rules: [reviewRule] };
  const declinePolicy = {
    ...reviewPolicy,
    rules: [
      {
        ...reviewRule,
        id: "always-decline",
        action: "DECLINE",
        score: 100,
        reason: "SYNTHETIC_DECLINE",
      },
    ],
  };
  const { a, b } = compareSyntheticPolicies(
    { version: "review", definition: reviewPolicy },
    { version: "decline", definition: declinePolicy },
    { size: 1 },
  );
  expect(a.confusionMatrix).toEqual({ tp: 0, fp: 0, tn: 0, fn: 0 });
  expect(a.metrics).toEqual({
    falsePositiveRate: { denominator: 0, value: null },
    falseNegativeRate: { denominator: 0, value: null },
    precision: { denominator: 0, value: null },
    recall: { denominator: 0, value: null },
    reviewRate: { denominator: 1, value: 1 },
    binaryCoverage: { denominator: 1, value: 0 },
  });
  expect(b.metrics.precision).toEqual({ denominator: 1, value: 0 });
  expect(b.metrics.recall).toEqual({ denominator: 0, value: null });
  expect(b.scoreDistribution.at(-1)).toEqual({
    from: 90,
    to: 100,
    FRAUD: 0,
    LEGITIMATE: 1,
  });
  expect(b.reasons).toEqual([
    { id: "always-decline", reason: "SYNTHETIC_DECLINE", count: 1 },
  ]);
});

test("an invalid revision is rejected before either policy is evaluated", () => {
  const evaluate = vi.spyOn(policy, "evaluate");
  try {
    expect(() =>
      compareSyntheticPolicies(initialPolicy, {
        version: "invalid",
        definition: {},
      }),
    ).toThrow("Invalid synthetic policy revision");
    expect(evaluate).not.toHaveBeenCalled();
  } finally {
    evaluate.mockRestore();
  }
});
