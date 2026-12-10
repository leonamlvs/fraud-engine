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
