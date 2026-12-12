import {
  decisionFor,
  evaluate,
  matches,
  type Action,
  type Policy,
  type Signals,
} from "./policy";
import type { ProviderAttempt } from "./providers";
import {
  targets,
  type Component,
  type ProviderField,
  type Workflow,
  type WorkflowNode,
} from "./workflow-definition";

type RuleMatch = { id: string; scope: Component | "assessment" };
type NodeOutput = {
  signals?: Signals;
  matches?: RuleMatch[];
  rawScore?: number;
  selected?: string;
  proposal?: Action | "ERROR";
};
type NodeStep = {
  node: WorkflowNode;
  ancestors: string[];
  inputs: ReadonlyMap<string, NodeOutput>;
  reusable: boolean;
};
export type NodeCheckpoint = {
  ancestors: string[];
  output: NodeOutput;
  reusable: boolean;
};

export type WorkflowCheckpoints = {
  load: () => Promise<{
    nodes: Map<string, NodeCheckpoint>;
    providers: Map<ProviderField, ProviderAttempt>;
  }>;
  saveNode: (id: string, checkpoint: NodeCheckpoint) => Promise<void>;
  saveProvider: (attempt: ProviderAttempt) => Promise<void>;
};

function mergeSignals(
  workflow: Workflow,
  inputs: ReadonlyMap<string, NodeOutput>,
) {
  const signals: { -readonly [name in keyof Signals]: Signals[name] } = {};
  for (const output of inputs.values()) {
    for (const [name, incoming] of Object.entries(output.signals ?? {}) as [
      keyof Signals,
      number | null,
    ][]) {
      if (!Object.hasOwn(signals, name)) {
        signals[name] = incoming;
        continue;
      }
      const mode =
        name === "features.ordersLastHour" ? undefined : workflow.merge[name];
      if (!mode) throw new Error("Workflow signal collision");
      const current = signals[name];
      signals[name] =
        current == null
          ? incoming
          : incoming == null
            ? current
            : Math[mode](current, incoming);
    }
  }
  return signals;
}

function matchesOnce(input: Iterable<RuleMatch>) {
  const unique = new Map<string, RuleMatch>();
  for (const match of input)
    unique.set(JSON.stringify([match.id, match.scope]), match);
  return [...unique.values()];
}

function selectFields<const Field extends keyof Signals>(
  values: Signals,
  fields: readonly Field[],
) {
  return Object.fromEntries(
    fields.map((field) => [field, values[field] ?? null]),
  );
}

function calculate(
  policy: Policy,
  workflow: Workflow,
  { node, inputs }: NodeStep,
  signals: Signals,
  components: ReadonlySet<Component>,
): NodeOutput {
  switch (node.type) {
    case "normalize":
      return { signals: selectFields(signals, ["features.ordersLastHour"]) };
    case "enrich":
      return { signals: selectFields(signals, node.fields) };
    case "condition": {
      const truth = matches(node.when, mergeSignals(workflow, inputs));
      return {
        selected:
          truth === null ? node.fallback : truth ? node.ifTrue : node.ifFalse,
      };
    }
    case "rules": {
      if (node.component && !components.has(node.component))
        return { matches: [] };
      const values = mergeSignals(workflow, inputs);
      const ruleIds = new Set(node.ruleIds);
      return {
        matches: policy.rules
          .filter(
            (rule) =>
              ruleIds.has(rule.id) && matches(rule.when, values) === true,
          )
          .map(({ id }) => ({ id, scope: node.component ?? "assessment" })),
      };
    }
    case "score": {
      const matched = matchesOnce(
        [...inputs.values()].flatMap((output) => output.matches ?? []),
      );
      const rules = new Map(policy.rules.map((rule) => [rule.id, rule]));
      return {
        matches: matched,
        rawScore: matched.reduce(
          (sum, { id }) => sum + (rules.get(id)?.score ?? 0),
          0,
        ),
      };
    }
    case "decision":
      return { proposal: node.action ?? "APPROVE" };
    case "review":
      return { proposal: "REVIEW" };
    case "error":
      return { proposal: "ERROR" };
  }
}

function* steps(policy: Policy, workflow: Workflow) {
  const pending = new Map<string, Set<string>>([
    [workflow.nodes[0]!.id, new Set()],
  ]);
  const outputs = new Map<string, NodeCheckpoint>();
  for (const node of workflow.nodes) {
    const parents = pending.get(node.id);
    if (!parents) continue;
    const ancestors = [...parents].sort();
    const inputs = new Map(
      ancestors.map((id) => [id, outputs.get(id)!.output]),
    );
    const reusable = ancestors.every((id) => outputs.get(id)!.reusable);
    const step: NodeStep = { node, ancestors, inputs, reusable };
    const checkpoint: NodeCheckpoint = yield step;
    outputs.set(node.id, checkpoint);
    const next = checkpoint.output.selected
      ? [checkpoint.output.selected]
      : targets(node);
    for (const target of next) {
      const previous = pending.get(target) ?? new Set<string>();
      previous.add(node.id);
      for (const ancestor of ancestors) previous.add(ancestor);
      pending.set(target, previous);
    }
  }

  const values = new Map(
    [...outputs].map(([id, checkpoint]) => [id, checkpoint.output]),
  );
  const signals = mergeSignals(workflow, values);
  const missing = policy.requiredSignals.filter(
    (name) => signals[name] == null,
  );
  const proposals = [...values.values()].flatMap(({ proposal }) =>
    proposal ? [proposal] : [],
  );
  const error = proposals.includes("ERROR")
    ? "WORKFLOW_ERROR"
    : missing.length && workflow.onMissing === "ERROR"
      ? "REQUIRED_SIGNAL_MISSING"
      : null;
  const scoreNodes = workflow.nodes.filter(({ type }) => type === "score");
  const matched = matchesOnce(
    scoreNodes.flatMap(({ id }) => values.get(id)?.matches ?? []),
  );
  const rules = new Map(policy.rules.map((rule) => [rule.id, rule]));
  const result =
    error || missing.length
      ? {
          decision: error ? null : ("REVIEW" as const),
          score: error ? null : policy.thresholds.review,
          reasons: [],
          missing,
        }
      : decisionFor(
          policy,
          matched.map(({ id }) => rules.get(id)!),
          missing,
          proposals.filter((proposal) => proposal !== "ERROR"),
        );
  const nodes = [...values].map(([id, { selected, rawScore, proposal }]) => ({
    id,
    ...(selected ? { selected } : {}),
    ...(rawScore === undefined ? {} : { rawScore }),
    ...(proposal ? { proposal } : {}),
  }));
  return {
    ...result,
    error,
    signals,
    nodes,
    matchedRules:
      error || missing.length
        ? []
        : matched.sort((left, right) => {
            if (left.id !== right.id) return left.id < right.id ? -1 : 1;
            return left.scope < right.scope
              ? -1
              : Number(left.scope > right.scope);
          }),
    ...(missing.length && !error
      ? { scoreSource: "missing-signal-review-floor" }
      : {}),
  };
}

const fixtureComponents: ReadonlySet<Component> = new Set(["CARD"]);

export function evaluateFixture(
  policy: Policy,
  signals: Signals,
  components: ReadonlySet<Component> = fixtureComponents,
) {
  if (!policy.workflow) return evaluate(policy, signals);
  const runner = steps(policy, policy.workflow);
  let current = runner.next();
  while (!current.done) {
    const step = current.value;
    current = runner.next({
      ancestors: step.ancestors,
      output: calculate(policy, policy.workflow, step, signals, components),
      reusable: true,
    });
  }
  return current.value;
}

export function temporaryProviderFailure({ status }: ProviderAttempt) {
  return (
    status === "TIMEOUT" ||
    status === "UNAVAILABLE" ||
    status === "RATE_LIMITED"
  );
}

export async function evaluateWorkflow(
  policy: Policy,
  workflow: Workflow,
  base: Signals,
  components: ReadonlySet<Component>,
  checkpoints: WorkflowCheckpoints,
  lookup: (
    fields: ProviderField[],
    save: (provider: ProviderAttempt) => Promise<void>,
  ) => Promise<{ attempts: ProviderAttempt[]; complete: boolean }>,
  signal: AbortSignal,
) {
  const saved = await checkpoints.load();
  const attempts: ProviderAttempt[] = [];
  const runner = steps(policy, workflow);
  let current = runner.next();
  while (!current.done) {
    signal.throwIfAborted();
    const step = current.value;
    const previous = saved.nodes.get(step.node.id);
    if (
      step.reusable &&
      previous &&
      previous.ancestors.length === step.ancestors.length &&
      previous.ancestors.every((id, index) => id === step.ancestors[index])
    ) {
      current = runner.next(previous);
      continue;
    }

    let values = base;
    let reusable = step.reusable;
    if (step.node.type === "enrich") {
      const fields = step.node.fields;
      const missing = fields.filter((field) => !saved.providers.has(field));
      if (missing.length) {
        const result = await lookup(missing, checkpoints.saveProvider);
        for (const attempt of result.attempts)
          saved.providers.set(attempt.field, attempt);
        attempts.push(...result.attempts);
        if (!result.complete) return { result: null, attempts };
      }
      const providers = fields.map((field) => saved.providers.get(field)!);
      reusable &&= !providers.some(temporaryProviderFailure);
      values = Object.fromEntries(
        providers.map(({ field, value }) => [field, value]),
      );
    }

    const checkpoint = {
      ancestors: step.ancestors,
      output: calculate(policy, workflow, step, values, components),
      reusable,
    };
    signal.throwIfAborted();
    await checkpoints.saveNode(step.node.id, checkpoint);
    current = runner.next(checkpoint);
  }
  return { result: current.value, attempts };
}
