import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Knex } from "knex";
import { isIdentifier, isRecord, uuid } from "../assessments/input";
import {
  type IntegrationScope,
  withIntegrationTransaction,
} from "../persistence/integration-scope";

export const callbackDestination = "fe.callback.deliver.v1";
const maxAttempts = 6;
type Target = {
  scope: IntegrationScope;
  endpoint: string;
  keyId: string;
  secret: Buffer;
};
type Delivery = {
  message_id: string;
  payload: unknown;
  attempts: number;
  traceparent: string | null;
};

export function loadCallbackTargets(env: NodeJS.ProcessEnv): Target[] {
  if (!env.RISK_CALLBACK_TARGETS_FILE) return [];
  const data: unknown = JSON.parse(
    readFileSync(env.RISK_CALLBACK_TARGETS_FILE, "utf8"),
  );
  if (!Array.isArray(data) || data.length > 32)
    throw new Error("Invalid callback targets configuration");
  const integrations = new Set<string>();
  return data.map((entry) => {
    if (
      !isRecord(entry) ||
      !isIdentifier(entry.keyId) ||
      !isIdentifier(entry.integrationId) ||
      typeof entry.tenantId !== "string" ||
      !uuid.test(entry.tenantId) ||
      typeof entry.secret !== "string" ||
      !/^[0-9a-f]{64}$/i.test(entry.secret) ||
      typeof entry.endpoint !== "string" ||
      !URL.canParse(entry.endpoint)
    )
      throw new Error("Invalid callback target");
    const endpoint = new URL(entry.endpoint);
    const loopback =
      env.NODE_ENV !== "production" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname);
    if (
      (endpoint.protocol !== "https:" &&
        !(loopback && endpoint.protocol === "http:")) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      throw new Error("Invalid callback endpoint");
    const scope = {
      tenantId: entry.tenantId.toLowerCase(),
      integrationId: entry.integrationId,
      demo: null,
    };
    const identity = JSON.stringify([scope.tenantId, scope.integrationId]);
    if (integrations.has(identity))
      throw new Error("Duplicate callback integration");
    integrations.add(identity);
    return {
      scope,
      endpoint: endpoint.href,
      keyId: entry.keyId,
      secret: Buffer.from(entry.secret, "hex"),
    };
  });
}

export function createCallbackRelay(
  db: Knex,
  targets: Target[],
  onFailure: () => void,
) {
  async function deliver(target: Target) {
    const token = randomUUID();
    const deliveries = await withIntegrationTransaction(
      db,
      target.scope,
      async (trx) => {
        const pending = trx("public.outbox_delivery")
          .where({ destination: callbackDestination, status: "PENDING" })
          .whereRaw("available_at <= clock_timestamp()");
        await pending
          .clone()
          .where("attempts", ">=", maxAttempts)
          .update({ status: "ABANDONED", relay_token: null });
        const rows = await trx("public.outbox_delivery as delivery")
          .join(
            "public.outbox as message",
            "message.message_id",
            "delivery.message_id",
          )
          .where({
            "delivery.destination": callbackDestination,
            "delivery.status": "PENDING",
            "message.type": "risk.decision.v1",
          })
          .where("delivery.attempts", "<", maxAttempts)
          .whereRaw("delivery.available_at <= clock_timestamp()")
          .orderBy(["delivery.available_at", "delivery.message_id"])
          .limit(4)
          .forUpdate("delivery")
          .skipLocked()
          .select<Delivery[]>(
            "message.message_id",
            "message.payload",
            "message.traceparent",
            "delivery.attempts",
          );
        if (rows.length)
          await trx("public.outbox_delivery")
            .where("destination", callbackDestination)
            .whereIn(
              "message_id",
              rows.map((row) => row.message_id),
            )
            .update({
              attempts: trx.raw("attempts + 1"),
              relay_token: token,
              available_at: trx.raw("clock_timestamp() + interval '5 seconds'"),
            });
        return rows;
      },
    );
    await Promise.all(
      deliveries.map(async (row) => {
        const raw = JSON.stringify(row.payload);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = createHmac("sha256", target.secret)
          .update(timestamp + ".")
          .update(raw)
          .digest("hex");
        let confirmed = false;
        try {
          const response = await fetch(target.endpoint, {
            method: "POST",
            body: raw,
            redirect: "error",
            signal: AbortSignal.timeout(1800),
            headers: {
              "Content-Type": "application/json",
              "X-Webhook-Timestamp": timestamp,
              "X-Webhook-Key-Id": target.keyId,
              "X-Webhook-Signature": signature,
              ...(row.traceparent ? { traceparent: row.traceparent } : {}),
            },
          });
          confirmed = response.ok;
          await response.body?.cancel();
        } catch {
          // Keep responsibility in the outbox when delivery is uncertain.
        }
        if (!confirmed) onFailure();
        await withIntegrationTransaction(db, target.scope, async (trx) => {
          const item = trx("public.outbox_delivery").where({
            destination: callbackDestination,
            status: "PENDING",
            message_id: row.message_id,
            relay_token: token,
          });
          await item.update(
            confirmed
              ? {
                  status: "CONFIRMED",
                  relay_token: null,
                  confirmed_at: trx.fn.now(),
                }
              : {
                  status:
                    row.attempts + 1 >= maxAttempts ? "ABANDONED" : "PENDING",
                  relay_token: null,
                  available_at: trx.raw(
                    "clock_timestamp() + ? * interval '1 millisecond'",
                    [250 * 2 ** row.attempts],
                  ),
                },
          );
        });
      }),
    );
  }
  return async () => {
    for (const target of targets) await deliver(target);
  };
}
