import type { Knex } from "knex";
import { withTenantTransaction } from "./tenant-context";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type DemoGeneration = Readonly<{
  tenantId: string;
  sessionId: string;
  generation: number;
}>;

export class DemoGenerationUnavailable extends Error {
  constructor() {
    super("Demo session generation is unavailable");
    this.name = "DemoGenerationUnavailable";
  }
}

/** Use the tenant, session and generation from an already authorized context. */
export async function withReadyDemoGeneration<Result>(
  db: Knex,
  scope: DemoGeneration,
  work: (transaction: Knex.Transaction) => Promise<Result>,
): Promise<Result> {
  const { tenantId, sessionId, generation } = scope;
  if (
    !uuid.test(sessionId) ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  ) {
    throw new DemoGenerationUnavailable();
  }

  return withTenantTransaction(db, tenantId, async (transaction) => {
    async function requireCurrentGeneration() {
      const { rows } = await transaction.raw<{ rows: { ready: boolean }[] }>(
        "SELECT public.lock_ready_demo_generation(?, ?, ?) AS ready",
        [tenantId, sessionId, generation],
      );
      if (rows[0]?.ready !== true) throw new DemoGenerationUnavailable();
    }

    await requireCurrentGeneration();
    // Keep the session lock until commit. Work must only use this transaction.
    const result = await work(transaction);
    await requireCurrentGeneration();
    return result;
  });
}
