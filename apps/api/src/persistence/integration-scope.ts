import type { Knex } from "knex";
import { withReadyDemoGeneration } from "./demo-session";
import { withTenantTransaction } from "./tenant-context";

export type IntegrationScope = Readonly<{
  tenantId: string;
  integrationId: string;
  demo: Readonly<{ sessionId: string; generation: number }> | null;
}>;

export type IntegrationScopeColumns = Readonly<{
  tenant_id: string;
  integration_id: string;
  session_id: string;
  generation: number;
}>;

const standaloneSession = "00000000-0000-0000-0000-000000000000";

/** The caller resolves authorization before opening the transaction. */
export function withIntegrationTransaction<Result>(
  db: Knex,
  scope: IntegrationScope,
  work: (
    transaction: Knex.Transaction,
    scope: IntegrationScopeColumns,
  ) => Promise<Result>,
): Promise<Result> {
  const { tenantId, integrationId, demo } = scope;
  const columns = {
    tenant_id: tenantId,
    integration_id: integrationId,
    session_id: demo?.sessionId ?? standaloneSession,
    generation: demo?.generation ?? 0,
  };

  async function execute(transaction: Knex.Transaction) {
    await transaction.raw(
      `SELECT set_config('fraud.session_id', ?, true),
              set_config('fraud.generation', ?, true),
              set_config('fraud.integration_id', ?, true)`,
      [columns.session_id, String(columns.generation), integrationId],
    );
    return work(transaction, columns);
  }

  return demo
    ? withReadyDemoGeneration(db, { tenantId, ...demo }, execute)
    : withTenantTransaction(db, tenantId, execute);
}
