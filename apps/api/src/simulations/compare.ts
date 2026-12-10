import { evaluate, parsePolicy } from "../assessments/policy";
import { createSyntheticDataset } from "./dataset";

type Revision = Readonly<{ version: string; definition: unknown }>;

export function compareSyntheticPolicies(
  a: Revision,
  b: Revision,
  { seed, size }: { seed?: number; size?: number } = {},
) {
  const policyA = parsePolicy(a.definition);
  const policyB = parsePolicy(b.definition);
  const dataset = createSyntheticDataset(seed, size);
  const countsA = { APPROVE: 0, REVIEW: 0, DECLINE: 0 };
  const countsB = { APPROVE: 0, REVIEW: 0, DECLINE: 0 };

  for (const signals of dataset.inputs) {
    const outcomeA = evaluate(policyA, signals);
    const outcomeB = evaluate(policyB, signals);
    if (outcomeA.decision === null || outcomeB.decision === null)
      throw new Error("Synthetic dataset lacks a required policy signal");

    countsA[outcomeA.decision]++;
    countsB[outcomeB.decision]++;
  }

  return {
    dataset: {
      version: dataset.version,
      seed: dataset.seed,
      asOf: dataset.asOf,
      size: dataset.inputs.length,
    },
    a: { version: a.version, counts: countsA },
    b: { version: b.version, counts: countsB },
  };
}
