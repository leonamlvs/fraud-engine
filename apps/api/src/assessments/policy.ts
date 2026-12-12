import { isIdentifier, isRecord } from "./input";
import { closed, parseWorkflow, type Workflow } from "./workflow-definition";

const signalNames = [
  "features.ordersLastHour",
  "features.deviceScore",
  "features.bureauScore",
  "features.riskScore",
] as const;
export type Signal = (typeof signalNames)[number];
export type Signals = Readonly<Partial<Record<Signal, number | null>>>;
type Truth = boolean | null;
const actions = ["APPROVE", "REVIEW", "DECLINE"] as const;
export type Action = (typeof actions)[number];
export type Predicate =
  | { op: "eq" | "gt" | "gte"; field: Signal; value: number }
  | { op: "in"; field: Signal; values: number[] }
  | { op: "exists"; field: Signal }
  | { op: "not"; arg: Predicate }
  | { op: "all" | "any"; args: Predicate[] };
type Rule = {
  id: string;
  when: Predicate;
  score?: number;
  action?: Action;
  reason: string;
};
export type Policy = {
  thresholds: { review: number; decline: number };
  requiredSignals: Signal[];
  rules: Rule[];
  workflow?: Workflow;
};

export const policyDefinitionBytes = 256 * 1024;
const maxRules = 64;
const maxDepth = 16;
const maxChildren = 32;
const maxOperations = 1024;

export function isSignal(value: unknown): value is Signal {
  return signalNames.some((field) => field === value);
}

function integer(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

export function isSignalValue(field: Signal, value: unknown): value is number {
  return integer(
    value,
    0,
    field === "features.ordersLastHour" ? Number.MAX_SAFE_INTEGER : 100,
  );
}

function predicate(
  value: unknown,
  depth: number,
  budget: { remaining: number },
): value is Predicate {
  if (depth > maxDepth || --budget.remaining < 0 || !isRecord(value))
    return false;
  switch (value.op) {
    case "eq":
    case "gt":
    case "gte":
      return (
        closed(value, ["op", "field", "value"]) &&
        isSignal(value.field) &&
        isSignalValue(value.field, value.value)
      );
    case "exists":
      return closed(value, ["op", "field"]) && isSignal(value.field);
    case "in": {
      const { field, values } = value;
      if (
        !closed(value, ["op", "field", "values"]) ||
        !isSignal(field) ||
        !Array.isArray(values) ||
        values.length < 1
      )
        return false;
      // Each list entry can require a comparison in addition to visiting the predicate.
      budget.remaining -= values.length;
      if (budget.remaining < 0) return false;
      for (const entry of values) {
        if (!isSignalValue(field, entry)) return false;
      }
      return true;
    }
    case "not":
      return (
        closed(value, ["op", "arg"]) && predicate(value.arg, depth + 1, budget)
      );
    case "all":
    case "any":
      if (
        !closed(value, ["op", "args"]) ||
        !Array.isArray(value.args) ||
        value.args.length < 2 ||
        value.args.length > maxChildren
      )
        return false;
      for (const entry of value.args) {
        if (!predicate(entry, depth + 1, budget)) return false;
      }
      return true;
    default:
      return false;
  }
}

function invalidPolicy(): never {
  throw new Error("Invalid synthetic policy revision");
}

export function parsePolicy(value: unknown): Policy {
  if (
    !closed(value, ["thresholds", "requiredSignals", "rules"], ["workflow"]) ||
    !closed(value.thresholds, ["review", "decline"]) ||
    !integer(value.thresholds.review, 1, 99) ||
    !integer(value.thresholds.decline, value.thresholds.review + 1, 100) ||
    !Array.isArray(value.requiredSignals) ||
    value.requiredSignals.length > signalNames.length ||
    !value.requiredSignals.every(isSignal) ||
    new Set(value.requiredSignals).size !== value.requiredSignals.length ||
    !Array.isArray(value.rules) ||
    value.rules.length < 1 ||
    value.rules.length > maxRules
  )
    invalidPolicy();
  const ruleCosts = new Map<string, number>();
  const budget = { remaining: maxOperations };
  const rules = Array.from(value.rules, (rule: unknown): Rule => {
    const before = budget.remaining;
    if (
      !closed(rule, ["id", "when", "reason"], ["score", "action"]) ||
      !isIdentifier(rule.id) ||
      ruleCosts.has(rule.id) ||
      !predicate(rule.when, 1, budget) ||
      !isIdentifier(rule.reason)
    )
      invalidPolicy();
    const hasScore = Object.hasOwn(rule, "score");
    const hasAction = Object.hasOwn(rule, "action");
    const score = hasScore ? rule.score : undefined;
    const action = hasAction
      ? actions.find((action) => action === rule.action)
      : undefined;
    if (
      (!hasScore && !hasAction) ||
      (hasScore && !integer(score, -100, 100)) ||
      (hasAction && action === undefined)
    )
      invalidPolicy();
    ruleCosts.set(rule.id, before - budget.remaining);
    return {
      id: rule.id,
      when: rule.when,
      reason: rule.reason,
      ...(typeof score === "number" ? { score } : {}),
      ...(action === undefined ? {} : { action }),
    };
  });
  const workflowBudget = { remaining: maxOperations };
  const workflow = Object.hasOwn(value, "workflow")
    ? parseWorkflow(
        value.workflow,
        ruleCosts,
        workflowBudget,
        (value): value is Predicate => predicate(value, 1, workflowBudget),
      )
    : undefined;
  const policy = {
    thresholds: {
      review: value.thresholds.review,
      decline: value.thresholds.decline,
    },
    requiredSignals: value.requiredSignals,
    rules,
    ...(workflow ? { workflow } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(policy)) > policyDefinitionBytes)
    invalidPolicy();
  return policy;
}

export function matches(condition: Predicate, signals: Signals): Truth {
  switch (condition.op) {
    case "exists":
      return signals[condition.field] != null;
    case "in": {
      const signal = signals[condition.field];
      return signal == null ? null : condition.values.includes(signal);
    }
    case "eq":
    case "gt":
    case "gte": {
      const signal = signals[condition.field];
      if (signal == null) return null;
      if (condition.op === "eq") return signal === condition.value;
      if (condition.op === "gt") return signal > condition.value;
      return signal >= condition.value;
    }
    case "not": {
      const result = matches(condition.arg, signals);
      return result === null ? null : !result;
    }
    case "all": {
      const results = condition.args.map((arg) => matches(arg, signals));
      return results.includes(false)
        ? false
        : results.includes(null)
          ? null
          : true;
    }
    case "any": {
      const results = condition.args.map((arg) => matches(arg, signals));
      return results.includes(true)
        ? true
        : results.includes(null)
          ? null
          : false;
    }
  }
}

export function decisionFor(
  policy: Policy,
  rules: readonly Rule[],
  missing: Signal[],
  proposals: readonly Action[] = [],
) {
  const score = Math.max(
    0,
    Math.min(
      100,
      rules.reduce((sum, rule) => sum + (rule.score ?? 0), 0),
    ),
  );
  const threshold =
    score >= policy.thresholds.decline
      ? 2
      : score >= policy.thresholds.review
        ? 1
        : 0;
  const highestProposal = proposals.reduce(
    (highest, action) => Math.max(highest, actions.indexOf(action)),
    threshold,
  );
  const severity = rules.reduce(
    (highest, rule) =>
      rule.action === undefined
        ? highest
        : Math.max(highest, actions.indexOf(rule.action)),
    highestProposal,
  );
  return {
    decision: actions[severity] ?? "DECLINE",
    score,
    reasons: rules
      .map(({ id, reason }) => ({ id, reason }))
      .sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id))),
    missing,
  };
}

export function evaluate(policy: Policy, signals: Signals) {
  const missing = policy.requiredSignals.filter(
    (name) => signals[name] == null,
  );
  if (missing.length)
    return { decision: null, score: null, reasons: [], missing };
  return decisionFor(
    policy,
    policy.rules.filter(({ when }) => matches(when, signals) === true),
    missing,
  );
}
