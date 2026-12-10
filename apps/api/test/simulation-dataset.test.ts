import { expect, test } from "vitest";
import { evaluate, parsePolicy } from "../src/assessments/policy";
import { providerPolicy } from "../src/assessments/policy-v2";
import { createSyntheticDataset } from "../src/simulations/dataset";

test("a seed fixes the dataset version, clock, inputs, labels and order", () => {
  const short = createSyntheticDataset(42, 1000);
  const full = createSyntheticDataset();
  expect(full.inputs).toHaveLength(10_000);
  expect(full.labels).toHaveLength(full.inputs.length);
  expect(short).toEqual(createSyntheticDataset(42, 1000));
  expect(short).toMatchObject({
    version: "synthetic-dataset-v1",
    seed: 42,
    asOf: "2026-01-01T00:00:00.000Z",
    inputs: full.inputs.slice(0, 1000),
    labels: full.labels.slice(0, 1000),
  });
  expect(full.inputs[0]).toEqual({
    "features.ordersLastHour": 4,
    "features.deviceScore": 7,
    "features.bureauScore": 17,
    "features.riskScore": 0,
  });
  expect(full.labels[0]).toBe("LEGITIMATE");
  expect(createSyntheticDataset(43, 1000).inputs).not.toEqual(short.inputs);
  expect(createSyntheticDataset(43, 1000).labels).not.toEqual(short.labels);
});

test("the evaluator receives only signals and each observed risk band contains both labels", () => {
  const { inputs, labels } = createSyntheticDataset(42, 1000);
  const policy = parsePolicy(providerPolicy.definition);
  const bands = new Map<number, Set<string>>();

  for (const [index, signals] of inputs.entries()) {
    expect(Object.keys(signals)).toEqual([
      "features.ordersLastHour",
      "features.deviceScore",
      "features.bureauScore",
      "features.riskScore",
    ]);
    expect(evaluate(policy, signals).missing).toEqual([]);
    const band = Math.min(4, Math.floor(signals["features.riskScore"] / 20));
    const seen = bands.get(band) ?? new Set<string>();
    seen.add(labels[index]!);
    bands.set(band, seen);
  }
  expect(bands.size).toBe(5);
  for (const seen of bands.values())
    expect(seen).toEqual(new Set(["FRAUD", "LEGITIMATE"]));
});

test("the generator rejects seeds and sizes outside its integer bounds", () => {
  for (const seed of [-1, 0.5, 2 ** 32, Number.NaN])
    expect(() => createSyntheticDataset(seed, 1)).toThrow(RangeError);
  for (const size of [0, 1.5, 10_001, Number.POSITIVE_INFINITY])
    expect(() => createSyntheticDataset(0, size)).toThrow(RangeError);
  expect(createSyntheticDataset(0, 1).inputs).toHaveLength(1);
  expect(createSyntheticDataset(2 ** 32 - 1, 1).inputs).toHaveLength(1);
});
