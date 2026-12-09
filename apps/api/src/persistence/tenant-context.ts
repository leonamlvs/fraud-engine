import type { Knex } from "knex";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function withTenantTransaction<Result>(
  db: Knex,
  authorizedTenantId: string,
  work: (transaction: Knex.Transaction) => Promise<Result>,
): Promise<Result> {
  if (!uuid.test(authorizedTenantId)) {
    throw new Error("Invalid tenant scope");
  }

  return db.transaction(
    async (transaction) => {
      const result = await transaction.raw<{ rowCount: number }>(
        `SELECT set_config('fraud.tenant_id', ?, true)
       WHERE session_user = 'fraud_engine_app'
         AND current_user = session_user
         AND row_security_active('public.tenant'::regclass)`,
        [authorizedTenantId],
      );
      if (result.rowCount !== 1) {
        throw new Error(
          "Tenant transactions require the runtime login and active row security",
        );
      }
      return work(transaction);
    },
    { isolationLevel: "read committed" },
  );
}
