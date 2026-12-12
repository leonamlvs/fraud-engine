import { expect, test, vi } from "vitest";
import { evaluateSnapshot } from "../src/assessments/evaluation";
import { parsePolicy } from "../src/assessments/policy";
import { providerPolicy } from "../src/assessments/policy-v2";
import { workflowPipelineVersion } from "../src/assessments/workflow-definition";
import {
  evaluateFixture,
  type NodeCheckpoint,
  type WorkflowCheckpoints,
} from "../src/assessments/workflow";
import type { Snapshot } from "../src/assessments/store";
import type { ProviderAttempt } from "../src/assessments/providers";
import { compareSyntheticPolicies } from "../src/simulations/compare";
import { workflowPolicy } from "./fixtures/policy-workflow";

const fields = {
  "features.ordersLastHour": 6,
  "features.deviceScore": 0,
  "features.bureauScore": 0,
  "features.riskScore": 0,
};
const device = "features.deviceScore";
const bureau = "features.bureauScore";

test("a join uses active parents only and counts a rule once per scope regardless of arrival order", () => {
  for (const reverse of [false, true]) {
    expect(
      evaluateFixture(parsePolicy(workflowPolicy(reverse)), fields),
    ).toMatchObject({
      decision: "REVIEW",
      score: 30,
      reasons: [{ id: "velocity-review" }],
      nodes: expect.arrayContaining([{ id: "joined", rawScore: 30 }]),
    });
  }
  const definition = workflowPolicy();
  const nodes = definition.workflow.nodes.map((node) =>
    node.id === "z-right" ? { ...node, component: "PIX" } : node,
  );
  const policy = parsePolicy({
    ...definition,
    workflow: { ...definition.workflow, nodes },
  });
  expect(
    evaluateFixture(policy, fields, new Set(["CARD", "PIX"])),
  ).toMatchObject({
    decision: "REVIEW",
    score: 60,
    matchedRules: [
      { id: "velocity-review", scope: "PIX" },
      { id: "velocity-review", scope: "assessment" },
    ],
  });
  expect(evaluateFixture(policy, fields, new Set(["CARD"]))).toMatchObject({
    decision: "REVIEW",
    score: 30,
  });
});

test("a skipped enrichment never contributes signals and UNKNOWN follows the explicit fallback", () => {
  const definition = workflowPolicy();
  const policy = parsePolicy({
    ...definition,
    workflow: { ...definition.workflow, onMissing: "REVIEW" },
  });
  const missing = evaluateFixture(policy, { ...fields, [device]: 90 });
  expect(missing).toMatchObject({
    decision: "REVIEW",
    score: 30,
    missing: [bureau],
    scoreSource: "missing-signal-review-floor",
    nodes: expect.arrayContaining([{ id: "branch", selected: "review" }]),
  });
  if (!("nodes" in missing)) throw new Error("Expected workflow evidence");
  expect(missing.nodes.map(({ id }) => id)).not.toContain("bureau");
  expect(evaluateFixture(policy, { ...fields, [device]: null })).toMatchObject({
    decision: null,
    error: "WORKFLOW_ERROR",
    nodes: expect.arrayContaining([{ id: "branch", selected: "error" }]),
  });
  expect(
    evaluateFixture(parsePolicy(definition), { ...fields, [device]: 90 }),
  ).toMatchObject({
    decision: null,
    error: "REQUIRED_SIGNAL_MISSING",
  });
});

test("terminal proposals share one finalizer and an explicit approval cannot undo a decline", () => {
  const definition = workflowPolicy();
  const nodes = definition.workflow.nodes.map((node) =>
    node.id === "joined"
      ? { ...node, next: ["decision", "another-decision", "review"] }
      : node,
  );
  const policy = parsePolicy({
    ...definition,
    workflow: {
      ...definition.workflow,
      nodes: [
        ...nodes,
        { id: "another-decision", type: "decision", action: "DECLINE" },
      ],
    },
  });
  expect(evaluateFixture(policy, fields)).toMatchObject({
    decision: "DECLINE",
    score: 30,
  });
});

test("workflow validation rejects invalid edges, unreachable nodes, collisions and excess operations", () => {
  const definition = workflowPolicy();
  const nodes = definition.workflow.nodes;
  const branch = nodes.find(({ id }) => id === "branch")!;
  const extraProducer = nodes.map((node) =>
    node.id === "risk"
      ? { ...node, fields: [device, "features.riskScore"] }
      : node,
  );
  for (const entries of [
    [...nodes, nodes[0]],
    [...nodes, { id: "disconnected", type: "review" }],
    nodes.map((node) =>
      node.id === "input" ? { ...node, next: ["missing"] } : node,
    ),
    nodes.map((node) =>
      node.id === "joined" ? { ...node, next: ["risk", "decision"] } : node,
    ),
    nodes.map((node) =>
      node.id === "z-right" ? { ...node, next: ["decision"] } : node,
    ),
    nodes.map((node) => {
      if (node.id === "bureau") return { ...node, next: ["joined"] };
      if (node.id === "joined") return { ...node, next: ["a-left"] };
      if (node.id === "a-left") return { ...node, next: ["decision"] };
      return node;
    }),
    nodes.map((node) =>
      node.id === "branch" ? { ...branch, fallback: undefined } : node,
    ),
    nodes.map((node) =>
      node.id === "decision" ? { ...node, type: "javascript" } : node,
    ),
    nodes.map((node) =>
      node.id === "a-left" ? { ...node, ruleIds: ["missing"] } : node,
    ),
    nodes.map((node) =>
      node.id === "a-left"
        ? { ...node, ruleIds: ["velocity-review", "device-risk"] }
        : node,
    ),
    extraProducer,
  ]) {
    expect(() =>
      parsePolicy({
        ...definition,
        workflow: { ...definition.workflow, nodes: entries },
      }),
    ).toThrow();
  }
  expect(() =>
    parsePolicy({
      ...definition,
      workflow: {
        ...definition.workflow,
        nodes: extraProducer,
        merge: { [device]: "first" },
      },
    }),
  ).toThrow();
  expect(() =>
    parsePolicy({
      ...definition,
      workflow: {
        ...definition.workflow,
        nodes: extraProducer,
        merge: { [device]: "max" },
      },
    }),
  ).not.toThrow();
  expect(() =>
    parsePolicy({
      ...definition,
      rules: definition.rules.map((rule) =>
        rule.id !== "velocity-review"
          ? rule
          : {
              ...rule,
              when: {
                op: "in",
                field: "features.ordersLastHour",
                values: Array(512).fill(6),
              },
            },
      ),
    }),
  ).toThrow();
});

function snapshot(policy: unknown = workflowPolicy()): Snapshot {
  return {
    assessment_id: "e5c011c4-57de-4ede-93dc-77dcc37f3a02",
    request_id: "synthetic-order",
    external_order_id: "synthetic-order",
    order_version: "1",
    tenant_id: "c7ed9a8c-d15e-45cd-9d31-cd539fe17401",
    session_id: "00000000-0000-0000-0000-000000000000",
    generation: "0",
    orders_last_hour: "6",
    pipeline_version: workflowPipelineVersion,
    provider_concurrency: 2,
    policy_version: "workflow-test",
    policy_definition: policy,
    traceparent: null,
    payload: {
      schemaVersion: 1,
      requestId: "synthetic-order",
      externalOrderId: "synthetic-order",
      orderVersion: 1,
      currency: "BRL",
      totalMinor: 1500,
      customerRef: "synthetic-bureau-retry",
      payments: [
        {
          paymentId: "card",
          method: "CARD",
          amountMinor: 1500,
          instrumentRef: "synthetic-card-01",
        },
      ],
      context: { deviceRef: "synthetic-device-01" },
    },
  };
}

test("failed provider outputs are replaced on retry while stable outputs are reused", async () => {
  const nodes = new Map<string, NodeCheckpoint>();
  const providers = new Map<ProviderAttempt["field"], ProviderAttempt>();
  const saveNode = vi.fn(async (id: string, checkpoint: NodeCheckpoint) => {
    if (checkpoint.reusable) nodes.set(id, checkpoint);
  });
  const saveProvider = vi.fn(async (provider: ProviderAttempt) => {
    if (provider.status === "OK") providers.set(provider.field, provider);
  });
  const checkpoints: WorkflowCheckpoints = {
    load: async () => ({
      nodes: new Map(nodes),
      providers: new Map(providers),
    }),
    saveNode,
    saveProvider,
  };
  const context = (attempt: number) => ({
    attempt,
    canStart: async () => true,
    expiresAt: performance.now() + 1000,
    signal: AbortSignal.timeout(1000),
    checkpoints,
  });
  const definition = workflowPolicy();
  const pinned = snapshot({
    ...definition,
    workflow: {
      ...definition.workflow,
      nodes: definition.workflow.nodes.map((node) =>
        node.id === "risk"
          ? { ...node, fields: [device, "features.riskScore"] }
          : node,
      ),
      merge: { [device]: "max" },
    },
  });
  expect(await evaluateSnapshot(pinned, context(1))).toMatchObject({
    outcome: {
      status: "ERROR",
      explanation: { error: "REQUIRED_SIGNAL_MISSING" },
    },
    retryAfterMs: 300,
  });
  expect(
    saveProvider.mock.calls.map(([provider]) => provider.provider),
  ).toEqual(["device", "bureau", "risk"]);
  saveNode.mockClear();
  saveProvider.mockClear();
  expect(await evaluateSnapshot(pinned, context(2))).toMatchObject({
    outcome: { status: "AWAITING_REVIEW", decision: "REVIEW", score: 30 },
  });
  expect(
    saveProvider.mock.calls.map(([provider]) => provider.provider),
  ).toEqual(["bureau"]);
  expect(saveNode.mock.calls.map(([node]) => node)).toContain("joined");
  expect(saveNode.mock.calls.map(([node]) => node)).not.toContain("input");
  expect(
    await evaluateSnapshot(pinned, { ...context(2), checkpoints: undefined }),
  ).toMatchObject({
    outcome: {
      status: "ERROR",
      explanation: { error: "WORKFLOW_UNAVAILABLE" },
    },
  });
  nodes.clear();
  providers.clear();
  expect(
    await evaluateSnapshot(pinned, {
      ...context(2),
      canStart: async () => false,
    }),
  ).toMatchObject({
    outcome: {
      status: "ERROR",
      explanation: { error: "PROVIDER_BUDGET_EXHAUSTED" },
    },
    retryAfterMs: 0,
  });
  nodes.clear();
  providers.clear();
  saveProvider.mockClear();
  const timedOut = {
    ...pinned,
    payload: { ...pinned.payload, customerRef: "synthetic-bureau-timeout" },
  };
  expect(await evaluateSnapshot(timedOut, context(2))).toMatchObject({
    outcome: {
      status: "ERROR",
      explanation: { error: "REQUIRED_SIGNAL_MISSING" },
    },
    retryAfterMs: 0,
  });
  expect(saveProvider.mock.calls.map(([receipt]) => receipt)).toContainEqual(
    expect.objectContaining({
      provider: "bureau",
      status: "TIMEOUT",
      value: null,
    }),
  );
});

test("A/B keeps technical graph errors out of the binary matrix and score distribution", () => {
  const report = compareSyntheticPolicies(
    { version: "graph", definition: workflowPolicy() },
    providerPolicy,
    { size: 20 },
  );
  expect(report.a.errors).toBeGreaterThan(0);
  expect(
    Object.values(report.a.counts).reduce((sum, count) => sum + count, 0) +
      report.a.errors!,
  ).toBe(20);
  expect(
    report.a.scoreDistribution.reduce(
      (sum, bin) => sum + bin.FRAUD + bin.LEGITIMATE,
      0,
    ),
  ).toBe(20 - report.a.errors!);
});
