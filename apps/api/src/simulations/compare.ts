import { parsePolicy } from "../assessments/policy";
import { evaluateFixture } from "../assessments/workflow";
import { createSyntheticDataset } from "./dataset";

type Revision = Readonly<{ version: string; definition: unknown }>;
type Outcome = ReturnType<typeof evaluateFixture>;
type Label = ReturnType<typeof createSyntheticDataset>["labels"][number];

function tally() {
  return {
    counts: { APPROVE: 0, REVIEW: 0, DECLINE: 0 },
    errors: 0,
    confusionMatrix: { tp: 0, fp: 0, tn: 0, fn: 0 },
    scoreDistribution: Array.from({ length: 10 }, (_, index) => ({
      from: index * 10,
      to: index === 9 ? 100 : index * 10 + 9,
      FRAUD: 0,
      LEGITIMATE: 0,
    })),
    reasons: new Map<string, { id: string; reason: string; count: number }>(),
  };
}

function record(
  result: ReturnType<typeof tally>,
  { decision, score, reasons }: Outcome,
  label: Label,
) {
  if (decision === null || score === null) {
    result.errors++;
    return;
  }
  result.scoreDistribution[Math.min(9, Math.floor(score / 10))]![label]++;
  for (const { id, reason } of reasons) {
    const existing = result.reasons.get(id);
    if (existing) existing.count++;
    else result.reasons.set(id, { id, reason, count: 1 });
  }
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
    counts: result.counts,
    ...(result.errors ? { errors: result.errors } : {}),
    confusionMatrix: result.confusionMatrix,
    scoreDistribution: result.scoreDistribution,
    reasons: Array.from(result.reasons.values()).sort((a, b) =>
      a.id < b.id ? -1 : 1,
    ),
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
    const outcomeA = evaluateFixture(policyA, signals);
    const outcomeB = evaluateFixture(policyB, signals);
    const label = dataset.labels[index]!;
    record(resultA, outcomeA, label);
    record(resultB, outcomeB, label);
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
