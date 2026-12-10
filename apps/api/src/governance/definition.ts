import { createHash } from "node:crypto";
import {
  AssessmentProblem,
  invalid,
  isIdentifier,
  isRecord,
} from "../assessments/input";
import { evaluate, isSignal, parsePolicy } from "../assessments/policy";

export function policyDefinition(value: unknown) {
  try {
    return parsePolicy(value);
  } catch {
    throw new AssessmentProblem(400, "INVALID_POLICY");
  }
}

export type PolicyDefinition = ReturnType<typeof policyDefinition>;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

export function digest(value: PolicyDefinition) {
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

type Difference = { path: string; before: unknown; after: unknown };

export function policyDiff(
  base: PolicyDefinition,
  proposed: PolicyDefinition,
): Difference[] {
  const differences: Difference[] = [];
  function compare(before: unknown, after: unknown, path: string) {
    if (JSON.stringify(canonical(before)) === JSON.stringify(canonical(after)))
      return;
    if (isRecord(before) && isRecord(after)) {
      for (const key of [
        ...new Set([...Object.keys(before), ...Object.keys(after)]),
      ].sort())
        compare(before[key], after[key], path + "/" + key);
    } else {
      differences.push({ path, before: before ?? null, after: after ?? null });
    }
  }
  compare(base.thresholds, proposed.thresholds, "/thresholds");
  compare(
    [...base.requiredSignals].sort(),
    [...proposed.requiredSignals].sort(),
    "/requiredSignals",
  );
  const rules = (policy: PolicyDefinition) =>
    Object.fromEntries(policy.rules.map((rule) => [rule.id, rule]));
  compare(rules(base), rules(proposed), "/rules");
  return differences;
}

export function proof(policy: PolicyDefinition, cases: unknown) {
  if (!Array.isArray(cases) || cases.length < 1 || cases.length > 8)
    throw invalid();
  const names = new Set<string>();
  const outcomes = cases.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      Object.keys(entry).length !== 3 ||
      !isIdentifier(entry.name) ||
      names.has(entry.name) ||
      !isRecord(entry.signals) ||
      (entry.expected !== "APPROVE" &&
        entry.expected !== "REVIEW" &&
        entry.expected !== "DECLINE" &&
        entry.expected !== null)
    )
      throw invalid();
    const signals: Record<string, number | null> = {};
    for (const [key, value] of Object.entries(entry.signals)) {
      if (
        !isSignal(key) ||
        (value !== null &&
          (typeof value !== "number" ||
            !Number.isSafeInteger(value) ||
            value < 0 ||
            (key !== "features.ordersLastHour" && value > 100)))
      )
        throw invalid();
      signals[key] = value;
    }
    names.add(entry.name);
    const actual = evaluate(policy, signals).decision;
    if (actual !== entry.expected)
      throw new AssessmentProblem(422, "POLICY_TEST_FAILED");
    return { name: entry.name, signals, expected: entry.expected, actual };
  });
  const baseline = Object.fromEntries(
    policy.requiredSignals.map((signal) => [signal, 0]),
  );
  const requiredSignals = policy.requiredSignals.map((signal) => {
    const decision = evaluate(policy, { ...baseline, [signal]: null }).decision;
    if (decision === "APPROVE")
      throw new AssessmentProblem(422, "POLICY_TEST_FAILED");
    return { signal, decision };
  });
  return { cases: outcomes, requiredSignals };
}
