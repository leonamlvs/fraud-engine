import { createHash } from "node:crypto";
import {
  AssessmentProblem,
  invalid,
  isIdentifier,
  isRecord,
} from "../assessments/input";
import { isSignal, isSignalValue, parsePolicy } from "../assessments/policy";
import { evaluateFixture } from "../assessments/workflow";
import { isComponent } from "../assessments/workflow-definition";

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
  compare(base.workflow, proposed.workflow, "/workflow");
  return differences;
}

export function proof(policy: PolicyDefinition, cases: unknown) {
  if (!Array.isArray(cases) || cases.length < 1 || cases.length > 8)
    throw invalid();
  const names = new Set<string>();
  const outcomes = cases.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      Object.keys(entry).some(
        (key) => !["name", "signals", "expected", "components"].includes(key),
      ) ||
      !isIdentifier(entry.name) ||
      names.has(entry.name) ||
      !isRecord(entry.signals) ||
      (entry.expected !== "APPROVE" &&
        entry.expected !== "REVIEW" &&
        entry.expected !== "DECLINE" &&
        entry.expected !== null)
    )
      throw invalid();
    const components =
      entry.components === undefined ? ["CARD" as const] : entry.components;
    if (
      !Array.isArray(components) ||
      components.length < 1 ||
      components.length > 2 ||
      !components.every(isComponent) ||
      new Set(components).size !== components.length
    )
      throw invalid();
    const signals: Record<string, number | null> = {};
    for (const [key, value] of Object.entries(entry.signals)) {
      if (!isSignal(key) || (value !== null && !isSignalValue(key, value)))
        throw invalid();
      signals[key] = value;
    }
    names.add(entry.name);
    const actual = evaluateFixture(
      policy,
      signals,
      new Set(components),
    ).decision;
    if (actual !== entry.expected)
      throw new AssessmentProblem(422, "POLICY_TEST_FAILED");
    return {
      name: entry.name,
      signals,
      expected: entry.expected,
      actual,
      ...(entry.components === undefined ? {} : { components }),
    };
  });
  const baseline = Object.fromEntries(
    policy.requiredSignals.map((signal) => [signal, 0]),
  );
  const requiredSignals = policy.requiredSignals.map((signal) => {
    const decision = evaluateFixture(policy, {
      ...baseline,
      [signal]: null,
    }).decision;
    if (decision === "APPROVE")
      throw new AssessmentProblem(422, "POLICY_TEST_FAILED");
    return { signal, decision };
  });
  return { cases: outcomes, requiredSignals };
}
