import { createHash, randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { withReadyDemoGeneration } from "./demo-session";
import { withTenantTransaction } from "./tenant-context";

type ValidatedAssessment = Readonly<{
  schemaVersion: 1;
  requestId: string;
  externalOrderId: string;
  orderVersion: number;
  currency: "BRL";
  totalMinor: number;
  customerRef: string;
  payments: readonly Readonly<{
    paymentId: string;
    method: "CARD" | "PIX";
    amountMinor: number;
    instrumentRef?: string;
  }>[];
  context?: Readonly<{
    deviceRef?: string;
    identityRef?: string;
    shippingAddressRef?: string;
    billingAddressRef?: string;
    regionCode?: string;
  }>;
}>;

type AssessmentRequest = Readonly<{
  tenantId: string;
  integrationId: string;
  demo: Readonly<{ sessionId: string; generation: number }> | null;
  payload: ValidatedAssessment;
  idempotencyKey: string;
  expiresAt: Date;
}>;

type AcceptanceRow = {
  assessment_id: string;
  accepted_at: Date;
  request_id: string;
  canonical_hash: string;
};

type Acceptance = Readonly<{ assessmentId: string; acceptedAt: Date }>;
const standaloneSession = "00000000-0000-0000-0000-000000000000";

export class AssessmentIdempotencyConflict extends Error {
  constructor() {
    super(
      "Assessment key or commercial version already used for another request",
    );
    this.name = "AssessmentIdempotencyConflict";
  }
}

function asciiOrder(left: string, right: string) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function canonicalHash(payload: ValidatedAssessment) {
  const payments = payload.payments.toSorted((left, right) =>
    asciiOrder(left.paymentId, right.paymentId),
  );
  const canonical = JSON.stringify(
    { ...payload, payments },
    (_key, value: unknown) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([left], [right]) =>
              asciiOrder(left, right),
            ),
          )
        : value,
  );
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Pass authorized scope and the validated v1 payload. The initial effect uses the same transaction. */
export function acceptAssessment(
  db: Knex,
  request: AssessmentRequest,
  onAccepted: (
    transaction: Knex.Transaction,
    acceptance: Acceptance,
  ) => Promise<void>,
): Promise<Acceptance> {
  const { tenantId, integrationId, demo, payload, idempotencyKey, expiresAt } =
    request;
  const identity = {
    tenant_id: tenantId,
    session_id: demo?.sessionId ?? standaloneSession,
    generation: demo?.generation ?? 0,
    integration_id: integrationId,
  };
  const version = {
    ...identity,
    external_order_id: payload.externalOrderId,
    order_version: payload.orderVersion,
  };
  type StoredAcceptance = AcceptanceRow & typeof version & { expires_at: Date };
  const key = {
    ...identity,
    operation: "assessment.create",
    key: idempotencyKey,
  };
  const hash = canonicalHash(payload);

  async function accept(transaction: Knex.Transaction) {
    await transaction.raw(
      `SELECT set_config('fraud.session_id', ?, true),
              set_config('fraud.generation', ?, true),
              set_config('fraud.integration_id', ?, true)`,
      [identity.session_id, String(identity.generation), integrationId],
    );

    const columns = [
      "assessment_id",
      "accepted_at",
      "request_id",
      "canonical_hash",
    ] as const;
    const findVersion = () =>
      transaction<AcceptanceRow>("public.assessment_acceptance")
        .where(version)
        .first(...columns);
    let record = await findVersion();
    let created = false;
    if (!record) {
      const [inserted] = await transaction<StoredAcceptance>(
        "public.assessment_acceptance",
      )
        .insert({
          ...version,
          assessment_id: randomUUID(),
          request_id: payload.requestId,
          canonical_hash: hash,
          expires_at: expiresAt,
        })
        .onConflict(Object.keys(version))
        .ignore()
        .returning(columns);
      // After a conflicting insert, READ COMMITTED makes the winning row visible.
      record = inserted ?? (await findVersion());
      created = inserted !== undefined;
    }
    if (!record)
      throw new Error("Assessment acceptance disappeared after conflict");
    if (
      record.request_id !== payload.requestId ||
      record.canonical_hash !== hash
    ) {
      throw new AssessmentIdempotencyConflict();
    }

    const [bound] = await transaction("public.idempotency_record")
      .insert({ ...key, assessment_id: record.assessment_id })
      .onConflict(Object.keys(key))
      .ignore()
      .returning("assessment_id");
    if (!bound) {
      const binding = await transaction<{ assessment_id: string }>(
        "public.idempotency_record",
      )
        .where(key)
        .first("assessment_id");
      if (!binding || binding.assessment_id !== record.assessment_id) {
        throw new AssessmentIdempotencyConflict();
      }
    }

    const acceptance = {
      assessmentId: record.assessment_id,
      acceptedAt: record.accepted_at,
    };
    if (created) await onAccepted(transaction, acceptance);
    return acceptance;
  }

  return demo
    ? withReadyDemoGeneration(db, { tenantId, ...demo }, accept)
    : withTenantTransaction(db, tenantId, accept);
}
