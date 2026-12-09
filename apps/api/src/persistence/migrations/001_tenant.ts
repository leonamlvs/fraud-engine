import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE public.tenant (
      id uuid PRIMARY KEY,
      name text NOT NULL,
      CONSTRAINT tenant_name_length CHECK (length(btrim(name)) BETWEEN 1 AND 128)
    );

    ALTER TABLE public.tenant ENABLE ROW LEVEL SECURITY;

    CREATE POLICY tenant_runtime_read ON public.tenant
      FOR SELECT TO fraud_engine_app
      USING (id = nullif(current_setting('fraud.tenant_id', true), '')::uuid);

    GRANT SELECT ON public.tenant TO fraud_engine_app;
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.schema.withSchema("public").dropTable("tenant");
}
