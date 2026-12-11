import { invalid, isIdentifier, isRecord, uuid } from "../assessments/input";

export const disputeStatuses = ["OPEN", "WON", "LOST", "CLOSED"] as const;
const disputeReasons = [
  "UNRECOGNIZED_TRANSACTION",
  "SERVICE_NOT_RECEIVED",
  "DUPLICATE_CHARGE",
  "OTHER_SYNTHETIC",
] as const;
const evidenceSources = ["SYNTHETIC_OPERATOR", "SYNTHETIC_SIMULATOR"] as const;
type Label = "FRAUD" | "LEGITIMATE";
type Common = {
  assessmentId: string;
  externalFeedbackId: string;
  revision: number;
  observedAt: string;
  paymentRef: string | null;
  evidence: (typeof evidenceSources)[number];
};
export type Feedback = Common &
  (
    | { kind: "OUTCOME"; label: Label }
    | {
        kind: "DISPUTE";
        label: Label | null;
        dispute: {
          status: (typeof disputeStatuses)[number];
          reason: (typeof disputeReasons)[number];
          amountMinor: number;
          currency: "BRL";
        };
      }
  );

function member<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return values.some((item) => item === value);
}
function integer(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

export function parseFeedback(body: unknown): Feedback {
  if (!isRecord(body)) throw invalid();
  const {
    assessmentId,
    externalFeedbackId,
    revision,
    observedAt,
    paymentRef,
    evidence,
    kind,
    label,
    dispute,
  } = body;
  if (
    typeof assessmentId !== "string" ||
    !uuid.test(assessmentId) ||
    typeof externalFeedbackId !== "string" ||
    !uuid.test(externalFeedbackId) ||
    !integer(revision, 1, 2_147_483_647) ||
    typeof observedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(observedAt) ||
    !Number.isFinite(Date.parse(observedAt)) ||
    new Date(observedAt).toISOString() !== observedAt ||
    (paymentRef !== null && !isIdentifier(paymentRef)) ||
    !member(evidenceSources, evidence) ||
    (label !== null && label !== "FRAUD" && label !== "LEGITIMATE")
  )
    throw invalid();
  const common = {
    assessmentId: assessmentId.toLowerCase(),
    externalFeedbackId: externalFeedbackId.toLowerCase(),
    revision,
    observedAt,
    paymentRef,
    evidence,
  };
  if (kind === "OUTCOME" && label !== null && Object.keys(body).length === 8)
    return { ...common, kind, label };

  if (
    kind !== "DISPUTE" ||
    !paymentRef ||
    Object.keys(body).length !== 9 ||
    !isRecord(dispute) ||
    Object.keys(dispute).length !== 4 ||
    !member(disputeStatuses, dispute.status) ||
    !member(disputeReasons, dispute.reason) ||
    !integer(dispute.amountMinor, 1, 100_000_000) ||
    dispute.currency !== "BRL" ||
    (dispute.status === "OPEN" && label !== null)
  )
    throw invalid();

  return {
    ...common,
    kind,
    label,
    dispute: {
      status: dispute.status,
      reason: dispute.reason,
      amountMinor: dispute.amountMinor,
      currency: "BRL",
    },
  };
}

export function parseFeedbackWindow(days: unknown, maturity: unknown) {
  function parse(
    value: unknown,
    min: number,
    max: number,
    defaultValue: number,
  ) {
    if (value === undefined) return defaultValue;
    if (
      typeof value !== "string" ||
      !/^(?:0|[1-9]\d{0,2})$/.test(value) ||
      !integer(Number(value), min, max)
    )
      throw invalid();
    return Number(value);
  }
  return {
    days: parse(days, 1, 90, 30),
    maturityDays: parse(maturity, 0, 30, 7),
  };
}
