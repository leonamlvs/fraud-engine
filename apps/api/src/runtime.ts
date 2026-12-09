import { ConsoleSpanExporter } from "@opentelemetry/sdk-trace-base";
import knex from "knex";
import { Pool } from "pg";
import pino from "pino";
import {
  createServiceAuthorizer,
  listRegisteredIntegrations,
} from "./service-auth";
import { createAssessmentStore } from "./assessments/store";
import { uuid } from "./assessments/input";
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
  const assessmentAccess = {
    read: createServiceAuthorizer(env, serviceName, "assessments:read"),
    write: createServiceAuthorizer(env, serviceName, "assessments:write"),
  };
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
  const database = knex({
    client: "pg",
    connection: {
      connectionString: config.databaseUrl,
      statement_timeout: 2500,
    },
    pool: { min: 0, max: 8 },
    acquireConnectionTimeout: 3000,
  });
  const assessments = createAssessmentStore(database);
  const registry = env.SERVICE_AUTH_GRANTS_FILE;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  async function processAuthorizedIntegrations(file: string) {
    const integrations = await listRegisteredIntegrations(file);
    const seen = new Set<string>();
    for (const integration of integrations) {
      if (!uuid.test(integration.tenantId)) continue;
      const scope = {
        ...integration,
        tenantId: integration.tenantId.toLowerCase(),
        demo: null,
      };
      const key = JSON.stringify([scope.tenantId, scope.integrationId]);
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        for (let task = 0; task < 4; task++) {
          if (!(await assessments.runNext(scope))) break;
        }
      } catch {
        logger.warn(
          { code: "ASSESSMENT_PROCESSING_RETRY" },
          "Assessment processing will retry",
        );
      }
    }
  }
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
    assessments,
    assessmentAccess,
    startAssessments() {
      if (!registry || timer) return;
      const tick = () => {
        running ??= processAuthorizedIntegrations(registry)
          .catch(() => {
            logger.warn(
              { code: "ASSESSMENT_SWEEP_UNAVAILABLE" },
              "Assessment sweep failed",
            );
          })
          .finally(() => {
            running = undefined;
          });
      };
      timer = setInterval(tick, 500).unref();
      tick();
    },
    checkReadiness: () => pool.query("SELECT 1"),
    async close() {
      clearInterval(timer);
      await running;
      await Promise.all([pool.end(), database.destroy()]);
      await tracing.provider.shutdown();
    },
  };
}
