import { evaluate, parsePolicy } from "../assessments/policy";
import { createSyntheticDataset } from "./dataset";

type Revision = Readonly<{ version: string; definition: unknown }>;
type Decision = NonNullable<ReturnType<typeof evaluate>["decision"]>;
type Label = ReturnType<typeof createSyntheticDataset>["labels"][number];

function tally() {
  return {
    counts: { APPROVE: 0, REVIEW: 0, DECLINE: 0 },
    confusionMatrix: { tp: 0, fp: 0, tn: 0, fn: 0 },
  };
}

function record(
  result: ReturnType<typeof tally>,
  decision: Decision,
  label: Label,
) {
  result.counts[decision]++;
  if (decision === "REVIEW") return;

  const { confusionMatrix } = result;
  if (decision === "DECLINE") {
    confusionMatrix[label === "FRAUD" ? "tp" : "fp"]++;
  } else {
    confusionMatrix[label === "FRAUD" ? "fn" : "tn"]++;
  }
}

function rate(numerator: number, denominator: number) {
  return { denominator, value: denominator ? numerator / denominator : null };
}

function summarize(
  version: string,
  result: ReturnType<typeof tally>,
  size: number,
) {
  const { tp, fp, tn, fn } = result.confusionMatrix;
  return {
    version,
    ...result,
    metrics: {
      falsePositiveRate: rate(fp, fp + tn),
      falseNegativeRate: rate(fn, fn + tp),
      precision: rate(tp, tp + fp),
      recall: rate(tp, tp + fn),
      reviewRate: rate(result.counts.REVIEW, size),
      binaryCoverage: rate(tp + fp + tn + fn, size),
    },
  };
}

export function compareSyntheticPolicies(
  a: Revision,
  b: Revision,
  { seed, size }: { seed?: number; size?: number } = {},
) {
  const policyA = parsePolicy(a.definition);
  const policyB = parsePolicy(b.definition);
  const dataset = createSyntheticDataset(seed, size);
  const resultA = tally();
  const resultB = tally();

  for (const [index, signals] of dataset.inputs.entries()) {
    const outcomeA = evaluate(policyA, signals);
    const outcomeB = evaluate(policyB, signals);
    if (outcomeA.decision === null || outcomeB.decision === null)
      throw new Error("Synthetic dataset lacks a required policy signal");

    const label = dataset.labels[index]!;
    record(resultA, outcomeA.decision, label);
    record(resultB, outcomeB.decision, label);
  }

  return {
    dataset: {
      version: dataset.version,
      seed: dataset.seed,
      asOf: dataset.asOf,
      size: dataset.inputs.length,
    },
    a: summarize(a.version, resultA, dataset.inputs.length),
    b: summarize(b.version, resultB, dataset.inputs.length),
  };
}
