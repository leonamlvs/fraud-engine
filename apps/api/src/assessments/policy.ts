import { isIdentifier, isRecord } from "./input";

const signalNames = [
  "features.ordersLastHour",
  "features.deviceScore",
  "features.bureauScore",
  "features.riskScore",
] as const;
type Signal = (typeof signalNames)[number];
type Signals = Readonly<Partial<Record<Signal, number | null>>>;
type Truth = boolean | null;
const actions = ["APPROVE", "REVIEW", "DECLINE"] as const;
type Action = (typeof actions)[number];
type Predicate =
  | { op: "gte"; field: Signal; value: number }
  | { op: "not"; arg: Predicate }
  | { op: "all" | "any"; args: Predicate[] };
type Rule = {
  id: string;
  when: Predicate;
  score: number;
  action: Action;
  reason: string;
};
type Policy = {
  thresholds: { review: number; decline: number };
  requiredSignals: Signal[];
  rules: Rule[];
};

function closed(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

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

function predicate(
  value: unknown,
  depth: number,
  budget: { remaining: number },
): value is Predicate {
  if (depth > 4 || --budget.remaining < 0 || !isRecord(value)) return false;
  if (value.op === "gte") {
    return (
      closed(value, ["op", "field", "value"]) &&
      isSignal(value.field) &&
      integer(
        value.value,
        0,
        value.field === "features.ordersLastHour"
          ? Number.MAX_SAFE_INTEGER
          : 100,
      )
    );
  }
  if (value.op === "not") {
    return (
      closed(value, ["op", "arg"]) && predicate(value.arg, depth + 1, budget)
    );
  }
  return (
    (value.op === "all" || value.op === "any") &&
    closed(value, ["op", "args"]) &&
    Array.isArray(value.args) &&
    value.args.length >= 2 &&
    value.args.length <= 4 &&
    value.args.every((entry: unknown) => predicate(entry, depth + 1, budget))
  );
}

function invalidPolicy(): never {
  throw new Error("Invalid synthetic policy revision");
}

export function parsePolicy(value: unknown): Policy {
  if (
    !closed(value, ["thresholds", "requiredSignals", "rules"]) ||
    !closed(value.thresholds, ["review", "decline"]) ||
    !integer(value.thresholds.review, 1, 99) ||
    !integer(value.thresholds.decline, value.thresholds.review + 1, 100) ||
    !Array.isArray(value.requiredSignals) ||
    value.requiredSignals.length > signalNames.length ||
    !value.requiredSignals.every(isSignal) ||
    new Set(value.requiredSignals).size !== value.requiredSignals.length ||
    !Array.isArray(value.rules) ||
    value.rules.length < 1 ||
    value.rules.length > 8
  )
    invalidPolicy();
  const ids = new Set<string>();
  const budget = { remaining: 32 };
  const rules = value.rules.map((rule: unknown): Rule => {
    if (
      !closed(rule, ["id", "when", "score", "action", "reason"]) ||
      !isIdentifier(rule.id) ||
      ids.has(rule.id) ||
      !predicate(rule.when, 1, budget) ||
      !integer(rule.score, -100, 100) ||
      !actions.some((action) => action === rule.action) ||
      !isIdentifier(rule.reason)
    )
      invalidPolicy();
    ids.add(rule.id);
    return {
      id: rule.id,
      when: rule.when,
      score: rule.score,
      action: rule.action as Action,
      reason: rule.reason,
    };
  });
  return {
    thresholds: {
      review: value.thresholds.review,
      decline: value.thresholds.decline,
    },
    requiredSignals: value.requiredSignals,
    rules,
  };
}

function matches(condition: Predicate, signals: Signals): Truth {
  switch (condition.op) {
    case "gte": {
      const signal = signals[condition.field];
      return signal == null ? null : signal >= condition.value;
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

export function evaluate(policy: Policy, signals: Signals) {
  const missing = policy.requiredSignals.filter(
    (name) => signals[name] == null,
  );
  if (missing.length)
    return { decision: null, score: null, reasons: [], missing };
  const rules = policy.rules.filter(
    ({ when }) => matches(when, signals) === true,
  );
  const score = Math.max(
    0,
    Math.min(
      100,
      rules.reduce((sum, rule) => sum + rule.score, 0),
    ),
  );
  const threshold =
    score >= policy.thresholds.decline
      ? 2
      : score >= policy.thresholds.review
        ? 1
        : 0;
  const severity = rules.reduce(
    (highest, rule) => Math.max(highest, actions.indexOf(rule.action)),
    threshold,
  );
  return {
    decision: actions[severity] ?? "DECLINE",
    score,
    reasons: rules
      .map(({ id, reason }) => ({ id, reason }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    missing,
  };
}
