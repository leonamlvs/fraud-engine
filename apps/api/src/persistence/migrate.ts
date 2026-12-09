import { join } from "node:path";
import knex from "knex";

async function migrate() {
  const connection = process.env.MIGRATION_DATABASE_URL;
  const url =
    connection && URL.canParse(connection) ? new URL(connection) : null;
  if (!url || !["postgresql:", "postgres:"].includes(url.protocol)) {
    console.error("MIGRATION_DATABASE_URL must be a PostgreSQL connection URL");
    process.exitCode = 1;
    return;
  }

  const db = knex({ client: "pg", connection });
  try {
    const [batch, migrations] = await db.migrate.latest({
      directory: join(__dirname, "migrations"),
      loadExtensions: [".js"],
    });
    console.log(JSON.stringify({ batch, applied: migrations }));
  } finally {
    await db.destroy();
  }
}

void migrate().catch(() => {
  console.error("DATABASE_MIGRATION_FAILED");
  process.exitCode = 1;
});
