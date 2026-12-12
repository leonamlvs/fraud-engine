import { expect, test } from "vitest";
import { evaluate, parsePolicy } from "../src/assessments/policy";
import { initialPolicy } from "../src/assessments/policy-v1";

const velocity = { op: "gte", field: "features.ordersLastHour", value: 5 };
const device = { op: "gte", field: "features.deviceScore", value: 80 };
const signals = (ordersLastHour: number, deviceScore: number | null) => ({
  "features.ordersLastHour": ordersLastHour,
  "features.deviceScore": deviceScore,
});

function definition(rules: unknown[]) {
  return { ...initialPolicy.definition, requiredSignals: [], rules };
}

function rule(id: string, when: unknown) {
  return { id, when, action: "REVIEW", reason: "MATCHED" };
}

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

test("all, any and not implement the complete three-valued truth table", () => {
  const truth = [true, false, null] as const;
  const truthTables = {
    all: [
      [true, false, null],
      [false, false, false],
      [null, false, null],
    ],
    any: [
      [true, true, true],
      [true, false, null],
      [true, null, null],
    ],
  };
  for (const op of ["all", "any"] as const) {
    const when = { op, args: [velocity, device] };
    const policy = parsePolicy(definition([rule("direct", when)]));
    const negated = parsePolicy(
      definition([rule("negated", { op: "not", arg: when })]),
    );
    for (const [i, left] of truth.entries()) {
      for (const [j, right] of truth.entries()) {
        const input = {
          "features.ordersLastHour": left === null ? null : left ? 5 : 4,
          "features.deviceScore": right === null ? null : right ? 80 : 79,
        };
        const expected = truthTables[op][i]?.[j];
        expect(evaluate(policy, input).decision).toBe(
          expected === true ? "REVIEW" : "APPROVE",
        );
        expect(evaluate(negated, input).decision).toBe(
          expected === false ? "REVIEW" : "APPROVE",
        );
      }
    }
  }
});

test.each([
  [{ op: "eq", value: 0 }, 0, 1],
  [{ op: "gt", value: 80 }, 81, 80],
  [{ op: "gte", value: 80 }, 80, 79],
  [{ op: "in", values: [0, 80] }, 80, 79],
] as const)("%j matches only typed, present values", (op, yes, no) => {
  const when = { ...op, field: "features.deviceScore" };
  const direct = parsePolicy(definition([rule("direct", when)]));
  const negated = parsePolicy(
    definition([rule("negated", { op: "not", arg: when })]),
  );
  expect(evaluate(direct, signals(0, yes)).decision).toBe("REVIEW");
  expect(evaluate(direct, signals(0, no)).decision).toBe("APPROVE");
  expect(evaluate(negated, signals(0, no)).decision).toBe("REVIEW");
  for (const input of [{}, signals(0, null)]) {
    expect(evaluate(direct, input).decision).toBe("APPROVE");
    expect(evaluate(negated, input).decision).toBe("APPROVE");
  }
});

test("exists treats zero as present and fails closed when the signal is required", () => {
  const when = { op: "exists", field: "features.deviceScore" };
  const policy = parsePolicy(
    definition([rule("absent", { op: "not", arg: when })]),
  );
  expect(evaluate(policy, signals(0, 0)).decision).toBe("APPROVE");
  expect(evaluate(policy, signals(0, null)).decision).toBe("REVIEW");
  expect(evaluate(policy, {}).decision).toBe("REVIEW");
  const strict = parsePolicy({
    ...policy,
    requiredSignals: ["features.deviceScore"],
  });
  expect(evaluate(strict, {}).decision).toBeNull();
});

test("score-only and action-only rules sum before clamping and preserve severity", () => {
  const when = { op: "exists", field: "features.ordersLastHour" };
  const score = (id: string, delta: number) => ({
    id,
    when,
    score: delta,
    reason: "SCORE_DELTA",
  });
  const approval = { ...rule("approval", when), action: "APPROVE" };
  const policy = parsePolicy(
    definition([score("z", 90), score("m", 90), score("b", -70), approval]),
  );
  expect(evaluate(policy, signals(0, 0))).toMatchObject({
    decision: "DECLINE",
    score: 100,
    reasons: [{ id: "approval" }, { id: "b" }, { id: "m" }, { id: "z" }],
  });
  expect(evaluate(policy, {}).score).toBe(0);
});

test("policy validation rejects duplicate IDs, unknown keys, and incompatible operands", () => {
  const { rules } = initialPolicy.definition;
  const [rule] = rules;
  for (const when of [
    { ...velocity, op: "exec" },
    { ...velocity, field: "request.riskScore" },
    { ...velocity, op: "eq", value: "5" },
    { ...device, op: "gt", value: 101 },
    { ...device, op: "exists" },
    { op: "in", field: device.field, values: [0, null] },
    { op: "in", field: device.field, values: [] },
    { op: "all", args: [velocity] },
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
  expect(() =>
    parsePolicy(
      definition([{ id: "empty-effect", when: velocity, reason: "MATCHED" }]),
    ),
  ).toThrow();
  expect(() =>
    parsePolicy(definition([{ ...rule, action: "ERROR" }])),
  ).toThrow();
});

test("the DSL accepts each boundary and rejects rules beyond it", () => {
  const nested = (depth: number) =>
    Array.from({ length: depth - 1 }).reduce<unknown>(
      (arg) => ({ op: "not", arg }),
      velocity,
    );
  const composed = (length: number) => ({
    op: "all",
    args: Array.from({ length }, () => velocity),
  });
  const list = (length: number) => ({
    op: "in",
    field: velocity.field,
    values: Array.from({ length }, (_, index) => index),
  });
  const rules = (length: number) =>
    Array.from({ length }, (_, index) => rule(`rule-${index}`, velocity));
  for (const [atLimit, overLimit] of [
    [[rule("deep", nested(16))], [rule("deep", nested(17))]],
    [[rule("wide", composed(32))], [rule("wide", composed(33))]],
    [rules(64), rules(65)],
    [
      [rule("one", list(511)), rule("two", list(511))],
      [rule("one", list(511)), rule("two", list(512))],
    ],
  ] as const) {
    expect(() => parsePolicy(definition([...atLimit]))).not.toThrow();
    expect(() => parsePolicy(definition([...overLimit]))).toThrow();
  }
});
