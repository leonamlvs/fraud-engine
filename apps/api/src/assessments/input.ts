import type { ValidatedAssessment } from "../persistence/assessment-acceptance";

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const syntheticRef = /^synthetic-[A-Za-z0-9][A-Za-z0-9._:-]{0,117}$/;
const paymentFields = ["paymentId", "method", "amountMinor", "instrumentRef"];
const signalFields = [
  "deviceRef",
  "identityRef",
  "shippingAddressRef",
  "billingAddressRef",
];
const requestFields = [
  "schemaVersion",
  "requestId",
  "externalOrderId",
  "orderVersion",
  "currency",
  "totalMinor",
  "customerRef",
  "payments",
  "context",
];

export class AssessmentProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export function invalid() {
  return new AssessmentProblem(400, "INVALID_REQUEST");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && identifier.test(value);
}

function isSynthetic(value: unknown): value is string {
  return typeof value === "string" && syntheticRef.test(value);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function proof(
  value: unknown,
): value is NonNullable<ValidatedAssessment["context"]> {
  return (
    isRecord(value) &&
    Object.entries(value).every(([key, signal]) =>
      key === "regionCode"
        ? typeof signal === "string" &&
          /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/.test(signal)
        : signalFields.includes(key) && isSynthetic(signal),
    )
  );
}

function payment(
  value: unknown,
): value is ValidatedAssessment["payments"][number] {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => paymentFields.includes(key)) &&
    isIdentifier(value.paymentId) &&
    positive(value.amountMinor) &&
    (value.method === "CARD"
      ? isSynthetic(value.instrumentRef)
      : value.method === "PIX" &&
        (!Object.hasOwn(value, "instrumentRef") ||
          isSynthetic(value.instrumentRef)))
  );
}

export function parseAssessment(body: unknown): ValidatedAssessment {
  if (
    !isRecord(body) ||
    !Object.keys(body).every((key) => requestFields.includes(key)) ||
    body.schemaVersion !== 1 ||
    !isIdentifier(body.requestId) ||
    !isIdentifier(body.externalOrderId) ||
    !positive(body.orderVersion) ||
    body.currency !== "BRL" ||
    !positive(body.totalMinor) ||
    !isSynthetic(body.customerRef) ||
    !Array.isArray(body.payments) ||
    body.payments.length < 1 ||
    body.payments.length > 2 ||
    !body.payments.every(payment) ||
    (Object.hasOwn(body, "context") && !proof(body.context))
  )
    throw invalid();
  const payments = body.payments as ValidatedAssessment["payments"];
  const total = payments.reduce(
    (sum, item) => sum + BigInt(item.amountMinor),
    0n,
  );
  if (
    new Set(payments.map(({ paymentId }) => paymentId)).size !==
      payments.length ||
    new Set(payments.map(({ method }) => method)).size !== payments.length ||
    total !== BigInt(body.totalMinor)
  )
    throw invalid();

  return {
    schemaVersion: body.schemaVersion,
    requestId: body.requestId,
    externalOrderId: body.externalOrderId,
    orderVersion: body.orderVersion,
    currency: body.currency,
    totalMinor: body.totalMinor,
    customerRef: body.customerRef,
    payments,
    ...(proof(body.context) ? { context: body.context } : {}),
  };
}

export function parseVersion(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^[1-9][0-9]{0,15}$/.test(value) ||
    !positive(Number(value))
  )
    throw invalid();
  return Number(value);
}
