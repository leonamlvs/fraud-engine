import { expect, test } from "vitest";
import { evaluate, parsePolicy } from "../src/assessments/policy";
import { initialPolicy } from "../src/assessments/policy-v1";

const velocity = { op: "gte", field: "features.ordersLastHour", value: 5 };
const device = { op: "gte", field: "features.deviceScore", value: 80 };
const signals = (ordersLastHour: number, deviceScore: number | null) => ({
  "features.ordersLastHour": ordersLastHour,
  "features.deviceScore": deviceScore,
});

test("the seed policy uses the fifth occurrence, applies severity, and fails closed for required signals", () => {
  const policy = parsePolicy(initialPolicy.definition);
  expect(evaluate(policy, signals(4, 0))).toMatchObject({
    decision: "APPROVE",
    score: 0,
  });
  expect(evaluate(policy, signals(5, 0))).toMatchObject({
    decision: "REVIEW",
    score: 30,
  });
  expect(evaluate(policy, signals(5, 90))).toMatchObject({
    decision: "DECLINE",
    score: 100,
    reasons: [{ id: "device-risk" }, { id: "velocity-review" }],
  });
  expect(evaluate(policy, signals(5, null))).toMatchObject({
    decision: null,
    score: null,
    missing: ["features.deviceScore"],
  });
});

test("the fixed operators implement three-valued logic when an optional signal is absent", () => {
  function decision(op: "all" | "any", orders: number) {
    const policy = parsePolicy({
      thresholds: { review: 30, decline: 70 },
      requiredSignals: [],
      rules: [
        {
          id: "rule",
          when: { op: "not", arg: { op, args: [velocity, device] } },
          score: 0,
          action: "REVIEW",
          reason: "KNOWN_FALSE",
        },
      ],
    });
    return evaluate(policy, signals(orders, null)).decision;
  }
  expect(decision("all", 4)).toBe("REVIEW"); // NOT(false AND unknown)
  expect(decision("all", 5)).toBe("APPROVE"); // NOT(true AND unknown)
  expect(decision("any", 4)).toBe("APPROVE"); // NOT(false OR unknown)
  expect(decision("any", 5)).toBe("APPROVE"); // NOT(true OR unknown)
});

test("policy validation rejects duplicate rule IDs, unknown fields and operators, and unbounded nesting", () => {
  const { rules } = initialPolicy.definition;
  const [rule] = rules;
  for (const when of [
    { ...velocity, op: "exec" },
    { ...velocity, field: "request.riskScore" },
    { op: "all", args: [velocity] },
    Array.from({ length: 5 }).reduce<unknown>(
      (arg) => ({ op: "not", arg }),
      velocity,
    ),
  ]) {
    expect(() =>
      parsePolicy({ ...initialPolicy.definition, rules: [{ ...rule, when }] }),
    ).toThrow();
  }
  expect(() =>
    parsePolicy({ ...initialPolicy.definition, rules: [rule, rule] }),
  ).toThrow();
  expect(() =>
    parsePolicy({
      ...initialPolicy.definition,
      thresholds: { review: 80, decline: 70 },
    }),
  ).toThrow();
});
