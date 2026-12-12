import { isIdentifier, isRecord } from "./input";
import type { Predicate } from "./policy";

export const workflowPipelineVersion = "synthetic-workflow-v1";
export const providerFields = [
  "features.deviceScore",
  "features.bureauScore",
  "features.riskScore",
] as const;
export type ProviderField = (typeof providerFields)[number];
export type Component = "CARD" | "PIX";
type SignalMerge = "min" | "max";

export function closed(
  value: unknown,
  required: string[],
  optional: string[] = [],
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every(
      (key) => required.includes(key) || optional.includes(key),
    )
  );
}

type Next = { next: string[] };
type NodeShape =
  | ({ type: "normalize" | "score" } & Next)
  | ({ type: "enrich"; fields: ProviderField[] } & Next)
  | ({ type: "rules"; ruleIds: string[]; component?: Component } & Next)
  | {
      type: "condition";
      when: Predicate;
      ifTrue: string;
      ifFalse: string;
      fallback: string;
    }
  | { type: "decision"; action?: "APPROVE" | "DECLINE" }
  | { type: "review" | "error" };

export type WorkflowNode = { id: string } & NodeShape;
export type Workflow = {
  version: 1;
  nodes: WorkflowNode[];
  merge: Partial<Record<ProviderField, SignalMerge>>;
  onMissing: "ERROR" | "REVIEW";
};

export function targets(node: WorkflowNode) {
  if (node.type === "condition")
    return [...new Set([node.ifTrue, node.ifFalse, node.fallback])];
  return "next" in node ? node.next : [];
}

function invalidWorkflow(): never {
  throw new Error("Invalid policy workflow");
}

function identifierList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 64 &&
    new Set(value).size === value.length &&
    Array.from(value).every(isIdentifier)
  );
}

function isProviderField(value: unknown): value is ProviderField {
  return providerFields.some((field) => field === value);
}

export function isComponent(value: unknown): value is Component {
  return value === "CARD" || value === "PIX";
}

function parseNode(
  value: unknown,
  condition: (value: unknown) => value is Predicate,
  useRule: (id: string) => void,
): WorkflowNode {
  if (!isRecord(value) || !isIdentifier(value.id)) invalidWorkflow();
  const { id, type } = value;
  if (type === "condition") {
    if (
      !closed(value, ["id", "type", "when", "ifTrue", "ifFalse", "fallback"]) ||
      !condition(value.when) ||
      !isIdentifier(value.ifTrue) ||
      !isIdentifier(value.ifFalse) ||
      !isIdentifier(value.fallback)
    )
      invalidWorkflow();
    return {
      id,
      type,
      when: value.when,
      ifTrue: value.ifTrue,
      ifFalse: value.ifFalse,
      fallback: value.fallback,
    };
  }
  if (type === "decision") {
    if (
      !closed(value, ["id", "type"], ["action"]) ||
      (Object.hasOwn(value, "action") &&
        value.action !== "APPROVE" &&
        value.action !== "DECLINE")
    )
      invalidWorkflow();
    return value.action === undefined
      ? { id, type }
      : { id, type, action: value.action as "APPROVE" | "DECLINE" };
  }
  if (type === "review" || type === "error") {
    if (!closed(value, ["id", "type"])) invalidWorkflow();
    return { id, type };
  }

  const { next } = value;
  if (!identifierList(next)) invalidWorkflow();
  const keys = ["id", "type", "next"];
  if ((type === "normalize" || type === "score") && closed(value, keys))
    return { id, type, next };
  if (type === "enrich") {
    if (
      !closed(value, [...keys, "fields"]) ||
      !identifierList(value.fields) ||
      !value.fields.every(isProviderField)
    )
      invalidWorkflow();
    return { id, type, next, fields: value.fields };
  }
  if (type === "rules") {
    if (
      !closed(value, [...keys, "ruleIds"], ["component"]) ||
      !identifierList(value.ruleIds) ||
      (Object.hasOwn(value, "component") && !isComponent(value.component))
    )
      invalidWorkflow();
    for (const rule of value.ruleIds) useRule(rule);
    return {
      id,
      type,
      next,
      ruleIds: value.ruleIds,
      ...(isComponent(value.component) ? { component: value.component } : {}),
    };
  }
  return invalidWorkflow();
}

function orderNodes(nodes: WorkflowNode[]) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (byId.size !== nodes.length) invalidWorkflow();
  const inbound = new Map(nodes.map((node) => [node.id, new Set<string>()]));
  for (const node of nodes) {
    for (const target of targets(node)) {
      const parents = inbound.get(target);
      if (!parents) invalidWorkflow();
      parents.add(node.id);
    }
  }
  const roots = nodes.filter((node) => !inbound.get(node.id)!.size);
  if (
    roots.length !== 1 ||
    roots[0]?.type !== "normalize" ||
    nodes.filter(({ type }) => type === "normalize").length !== 1
  )
    invalidWorkflow();

  const ready = [roots[0].id];
  const unscored = new Set(ready);
  const ordered: WorkflowNode[] = [];
  while (ready.length) {
    const node = byId.get(ready.shift()!)!;
    ordered.push(node);
    if (node.type === "decision" && unscored.has(node.id)) invalidWorkflow();
    for (const target of targets(node)) {
      if (
        node.type === "rules" ||
        (unscored.has(node.id) && node.type !== "score")
      )
        unscored.add(target);
      const parents = inbound.get(target)!;
      parents.delete(node.id);
      if (!parents.size) ready.push(target);
    }
    ready.sort();
  }
  if (ordered.length !== nodes.length) invalidWorkflow();
  return ordered;
}

export function parseWorkflow(
  value: unknown,
  ruleCosts: ReadonlyMap<string, number>,
  budget: { remaining: number },
  condition: (value: unknown) => value is Predicate,
): Workflow {
  if (
    !closed(value, ["version", "nodes"], ["merge", "onMissing"]) ||
    value.version !== 1 ||
    !Array.isArray(value.nodes) ||
    value.nodes.length < 2 ||
    value.nodes.length > 64 ||
    (Object.hasOwn(value, "onMissing") &&
      value.onMissing !== "ERROR" &&
      value.onMissing !== "REVIEW")
  )
    invalidWorkflow();

  const merge: Workflow["merge"] = {};
  if (Object.hasOwn(value, "merge")) {
    if (!isRecord(value.merge)) invalidWorkflow();
    for (const [field, mode] of Object.entries(value.merge)) {
      if (!isProviderField(field) || (mode !== "min" && mode !== "max"))
        invalidWorkflow();
      merge[field] = mode;
    }
  }

  const usedRules = new Set<string>();
  const nodes = Array.from(value.nodes, (node: unknown) =>
    parseNode(node, condition, (rule) => {
      const cost = ruleCosts.get(rule);
      if (cost === undefined || (budget.remaining -= cost) < 0)
        invalidWorkflow();
      usedRules.add(rule);
    }),
  );
  if (usedRules.size !== ruleCosts.size) invalidWorkflow();

  const sources = new Set<ProviderField>();
  for (const node of nodes) {
    if (node.type !== "enrich") continue;
    for (const field of node.fields) {
      if (sources.has(field) && !merge[field]) invalidWorkflow();
      sources.add(field);
    }
  }

  return {
    version: 1,
    nodes: orderNodes(nodes),
    merge,
    onMissing: value.onMissing === "REVIEW" ? "REVIEW" : "ERROR",
  };
}
