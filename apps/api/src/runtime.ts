import { createOperatorSession } from "./operator-session";
import { createReviewAuthorization, createReviewDesk } from "./reviews/service";
import {
  createPolicyAuthorization,
  createPolicyGovernance,
  policyRoles,
} from "./governance/service";
import { createSimulations } from "./simulations/service";
import { createFeedbackStore } from "./feedback/store";
import knex from "knex";
import { Pool } from "pg";
import pino from "pino";
import { createServiceAuthorizer } from "./service-auth";
import { createAssessmentStore } from "./assessments/store";
import { providerConcurrency } from "./assessments/providers";
import type { IntegrationScope } from "./persistence/integration-scope";
import {
  createAssessmentHandler,
  createDispatch,
  pendingScopes,
} from "./assessments/dispatch";
import { createAssessmentOutbox } from "./messaging/assessment-outbox";
import {
  consumeAssessments,
  createConfirmedPublisher,
  createRabbitSession,
  declareAssessmentQueues,
  rabbitEndpoint,
} from "./messaging/rabbitmq";
import { createCallbackRelay, loadCallbackTargets } from "./messaging/callback";
import { createRuntimeTracing } from "./telemetry";
import { createCoordinatedDemo } from "./demo/coordinated";
import { DemoGenerationUnavailable } from "./persistence/demo-session";
import { createOperationsAnalytics } from "./analytics/operations";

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

function background(
  interval: number,
  work: () => Promise<void>,
  onError: () => void,
) {
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let failed = false;
  function tick() {
    running ??= work()
      .then(() => {
        failed = false;
      })
      .catch(() => {
        if (!failed) onError();
        failed = true;
      })
      .finally(() => {
        running = undefined;
      });
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(tick, interval);
      tick();
    },
    async close() {
      clearInterval(timer);
      await running;
    },
  };
}

export function createRuntime(
  env: NodeJS.ProcessEnv,
  processName = serviceName,
) {
  const config = loadConfig(env);
  const transport = env.ASSESSMENT_TRANSPORT ?? "postgres";
  if (transport !== "postgres" && transport !== "rabbitmq")
    throw new Error("ASSESSMENT_TRANSPORT must be postgres or rabbitmq");
  const concurrency = providerConcurrency(env.ASSESSMENT_PROVIDER_CONCURRENCY);
  const endpoint =
    transport === "rabbitmq" ? rabbitEndpoint(env.RABBITMQ_URL) : undefined;
  const callbackTargets = loadCallbackTargets(env);
  const authorizeService = createServiceAuthorizer(env, serviceName);
  const coordinated = env.LOCAL_DEMO_COORDINATOR === "enabled";
  const authorizeCoordinator = coordinated
    ? createServiceAuthorizer(env, serviceName, "demo:coordinate")
    : undefined;
  const databaseEndpoint = new URL(config.databaseUrl);
  if (
    coordinated &&
    (!authorizeCoordinator ||
      env.NODE_ENV === "production" ||
      transport !== "postgres" ||
      !["127.0.0.1", "::1"].includes(config.host) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(
        databaseEndpoint.hostname,
      ) ||
      databaseEndpoint.searchParams.has("host"))
  ) {
    throw new Error(
      "The coordinated demo requires loopback API and database endpoints, PostgreSQL transport and OIDC",
    );
  }
  const assessmentAccess = {
    read: createServiceAuthorizer(env, serviceName, "assessments:read"),
    write: createServiceAuthorizer(env, serviceName, "assessments:write"),
    cancel: createServiceAuthorizer(env, serviceName, "assessments:cancel"),
  };
  const logger = pino({
    base: {
      service: processName,
      environment: env.NODE_ENV ?? "development",
      version: "0.0.0",
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
  const tracing = createRuntimeTracing(processName, env);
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
  const reviewGrants = env.ADMIN_REVIEW_GRANTS_FILE;
  const policyGrants = env.ADMIN_POLICY_GRANTS_FILE;
  const operator = createOperatorSession(env, "fraud-engine-operator", [
    ...(reviewGrants ? ["risk-analyst"] : []),
    ...(policyGrants ? policyRoles : []),
  ]);
  if (operator && !reviewGrants && !policyGrants)
    throw new Error("An operator grant registry is required");
  const reviews =
    operator && reviewGrants
      ? {
          desk: createReviewDesk(database),
          authorize: createReviewAuthorization(reviewGrants),
        }
      : undefined;
  const governance =
    operator && policyGrants
      ? {
          store: createPolicyGovernance(database),
          authorize: createPolicyAuthorization(policyGrants),
        }
      : undefined;
  const store = createAssessmentStore(database, concurrency);
  const dispatch = createDispatch(database, coordinated);
  const execute = createAssessmentHandler(database);
  const assessments = {
    ...store,
    async runNext(scope: IntegrationScope) {
      if (await dispatch.recoverOne(scope)) return true;
      const queued = await dispatch.reserve(scope);
      if (!queued) return false;
      await execute(queued.command, queued.correlationId);
      return true;
    },
  };
  const outbox = createAssessmentOutbox(database);
  const scheduler = background(
    200,
    async () => {
      if (coordinated)
        await database.raw("SELECT public.expire_coordinated_demo_sessions()");
      const queued = await dispatch.tick();
      if (transport === "postgres") {
        await Promise.all(
          queued.map(({ command, correlationId }) =>
            execute(command, correlationId).catch((error: unknown) => {
              if (
                !command.demo ||
                !(error instanceof DemoGenerationUnavailable)
              )
                throw error;
            }),
          ),
        );
      }
    },
    () =>
      logger.warn(
        { code: "ASSESSMENT_SCHEDULER_UNAVAILABLE" },
        "Assessment scheduler will retry",
      ),
  );
  const retention = coordinated
    ? background(
        5000,
        async () => {
          await database.raw("SELECT public.purge_coordinated_demo_batch()");
        },
        () =>
          logger.warn(
            { code: "DEMO_RETENTION_FAILED" },
            "Demo retention sweep will retry",
          ),
      )
    : undefined;

  const publisher =
    endpoint &&
    createRabbitSession(
      endpoint,
      (connection) => connection.createConfirmChannel(),
      async (channel) => {
        await declareAssessmentQueues(channel);
        return createConfirmedPublisher(channel);
      },
    );
  const relay =
    publisher &&
    background(
      200,
      async () => {
        const publish = await publisher.get();
        for (const scope of await pendingScopes(database)) {
          await Promise.all(
            (await outbox.claim(scope)).map(async (delivery) => {
              try {
                await publish(delivery);
              } catch {
                await outbox.defer(delivery);
                return;
              }
              await outbox.confirm(delivery);
            }),
          );
        }
      },
      () =>
        logger.warn(
          { code: "ASSESSMENT_RELAY_UNAVAILABLE" },
          "Assessment relay will retry",
        ),
    );

  const callback = callbackTargets.length
    ? background(
        250,
        createCallbackRelay(database, callbackTargets, () =>
          logger.warn(
            { code: "RISK_CALLBACK_DELIVERY_FAILED" },
            "Risk callback delivery failed",
          ),
        ),
        () =>
          logger.warn(
            { code: "RISK_CALLBACK_RELAY_UNAVAILABLE" },
            "Risk callback relay will retry",
          ),
      )
    : undefined;

  const worker =
    endpoint &&
    createRabbitSession(
      endpoint,
      (connection) => connection.createChannel(),
      async (channel) => {
        await declareAssessmentQueues(channel);
        return consumeAssessments(channel, execute, (reason) => {
          logger.warn(
            { code: "ASSESSMENT_DELIVERY_FAILED", reason },
            "Assessment delivery failed",
          );
          if (reason === "channel") void channel.close().catch(() => undefined);
        });
      },
    );
  let stopConsumer: (() => Promise<void>) | undefined;
  const consumer =
    worker &&
    background(
      1000,
      async () => {
        stopConsumer = await worker.get();
      },
      () =>
        logger.warn(
          { code: "ASSESSMENT_WORKER_UNAVAILABLE" },
          "Assessment worker will retry",
        ),
    );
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
    coordinatedDemo: authorizeCoordinator
      ? createCoordinatedDemo(database, authorizeCoordinator, store)
      : undefined,
    assessmentAccess,
    operator,
    reviews,
    operationsAnalytics: reviews
      ? createOperationsAnalytics(database)
      : undefined,
    governance,
    simulations: governance ? createSimulations(database) : undefined,
    feedback: {
      store: createFeedbackStore(database),
      authorize: createServiceAuthorizer(
        env,
        serviceName,
        "assessments:feedback",
      ),
    },
    startAssessments() {
      scheduler.start();
      retention?.start();
      if (relay) relay.start();
      callback?.start();
    },
    startAssessmentWorker() {
      if (!consumer)
        throw new Error("The worker requires ASSESSMENT_TRANSPORT=rabbitmq");
      consumer.start();
    },
    checkReadiness: () => pool.query("SELECT 1"),
    async close() {
      await Promise.all([
        scheduler.close(),
        retention?.close(),
        relay && relay.close(),
        consumer && consumer.close(),
        callback?.close(),
      ]);
      await stopConsumer?.().catch(() => undefined);
      await Promise.all([
        publisher && publisher.close(),
        worker && worker.close(),
      ]);
      await Promise.all([pool.end(), database.destroy()]);
      await tracing.provider.shutdown();
    },
  };
}
