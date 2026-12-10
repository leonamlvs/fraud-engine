import { initialPolicy } from "./policy-v1";

export const providerPipelineVersion = "synthetic-pipeline-v2";

export const providerPolicy = {
  version: "synthetic-policy-v2",
  definition: {
    thresholds: initialPolicy.definition.thresholds,
    requiredSignals: [
      ...initialPolicy.definition.requiredSignals,
      "features.bureauScore",
      "features.riskScore",
    ],
    rules: [
      ...initialPolicy.definition.rules,
      {
        id: "bureau-risk",
        when: { op: "gte", field: "features.bureauScore", value: 50 },
        score: 40,
        action: "REVIEW",
        reason: "BUREAU_RISK",
      },
      {
        id: "payment-risk",
        when: { op: "gte", field: "features.riskScore", value: 80 },
        score: 80,
        action: "DECLINE",
        reason: "PAYMENT_RISK",
      },
    ],
  },
} as const;
