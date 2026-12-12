import { providerPolicy } from "../../src/assessments/policy-v2";

export function workflowPolicy(reverse = false) {
  const left = reverse ? "z-left" : "a-left";
  const right = reverse ? "a-right" : "z-right";
  return {
    ...providerPolicy.definition,
    workflow: {
      version: 1,
      nodes: [
        { id: "input", type: "normalize", next: ["device", "risk"] },
        {
          id: "device",
          type: "enrich",
          fields: ["features.deviceScore"],
          next: ["branch"],
        },
        {
          id: "branch",
          type: "condition",
          when: { op: "eq", field: "features.deviceScore", value: 0 },
          ifTrue: "bureau",
          ifFalse: "review",
          fallback: "error",
        },
        {
          id: "bureau",
          type: "enrich",
          fields: ["features.bureauScore"],
          next: [left],
        },
        {
          id: left,
          type: "rules",
          ruleIds: ["velocity-review", "bureau-risk", "device-risk"],
          next: ["joined"],
        },
        {
          id: "risk",
          type: "enrich",
          fields: ["features.riskScore"],
          next: [right],
        },
        {
          id: right,
          type: "rules",
          ruleIds: ["velocity-review", "payment-risk"],
          next: ["joined"],
        },
        { id: "joined", type: "score", next: ["decision"] },
        { id: "review", type: "review" },
        { id: "error", type: "error" },
        { id: "decision", type: "decision" },
      ],
    },
  };
}
