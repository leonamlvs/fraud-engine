export const demoTenants = {
  a: "c7ed9a8c-d15e-45cd-9d31-cd539fe17401",
  b: "c7ed9a8c-d15e-45cd-9d31-cd539fe17402",
} as const;
export const pipelineVersion = "synthetic-pipeline-v1";

export const initialPolicy = {
  version: "synthetic-policy-v1",
  definition: {
    thresholds: { review: 30, decline: 70 },
    requiredSignals: ["features.ordersLastHour", "features.deviceScore"],
    rules: [
      {
        id: "velocity-review",
        when: { op: "gte", field: "features.ordersLastHour", value: 5 },
        score: 30,
        action: "REVIEW",
        reason: "HIGH_VELOCITY",
      },
      {
        id: "device-risk",
        when: { op: "gte", field: "features.deviceScore", value: 80 },
        score: 80,
        action: "DECLINE",
        reason: "DEVICE_RISK",
      },
    ],
  },
} as const;

export function syntheticDeviceScore(deviceRef?: string) {
  switch (deviceRef) {
    case "synthetic-device-01":
      return 0;
    case "synthetic-device-blocked":
      return 90;
    default:
      return null;
  }
}
