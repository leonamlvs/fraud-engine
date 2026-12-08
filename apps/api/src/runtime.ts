import { ConsoleSpanExporter } from "@opentelemetry/sdk-trace-base";
import { Pool } from "pg";
import pino from "pino";
import { createServiceAuthorizer } from "./service-auth";
import { createTracing } from "./telemetry";

export const serviceName = "fraud-engine-api";

export function loadConfig(env: NodeJS.ProcessEnv) {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl || !URL.canParse(databaseUrl)) {
    throw new Error("DATABASE_URL must be a PostgreSQL connection URL");
  }

  const protocol = new URL(databaseUrl).protocol;
  if (protocol !== "postgresql:" && protocol !== "postgres:") {
    throw new Error("DATABASE_URL must be a PostgreSQL connection URL");
  }

  const port = Number(env.PORT ?? 3002);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  return { databaseUrl, port, host: env.HOST ?? "127.0.0.1" };
}

export function createPool(databaseUrl: string) {
  return new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 1500,
    query_timeout: 1500,
    statement_timeout: 1500,
  });
}

export function createRuntime(env: NodeJS.ProcessEnv) {
  const config = loadConfig(env);
  const authorizeService = createServiceAuthorizer(env, serviceName);
  const logger = pino({
    base: {
      service: serviceName,
      environment: env.NODE_ENV ?? "development",
      version: "0.0.0",
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
  const exporter =
    env.OTEL_TRACES_EXPORTER === "console"
      ? new ConsoleSpanExporter()
      : undefined;
  const tracing = createTracing(serviceName, exporter);
  const pool = createPool(config.databaseUrl);
  pool.on("error", () => {
    logger.warn(
      { code: "POSTGRES_IDLE_CONNECTION_ERROR" },
      "PostgreSQL connection failed",
    );
  });

  return {
    config,
    logger,
    tracer: tracing.tracer,
    authorizeService,
    checkReadiness: () => pool.query("SELECT 1"),
    async close() {
      await pool.end();
      await tracing.provider.shutdown();
    },
  };
}
