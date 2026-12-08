import "reflect-metadata";
import {
  Controller,
  Get,
  Inject,
  Module,
  ServiceUnavailableException,
  type INestApplication,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { Tracer } from "@opentelemetry/api";
import type { Logger } from "pino";
import { requestTelemetry } from "./telemetry";

export interface AppDependencies {
  checkReadiness: () => Promise<unknown>;
  logger: Logger;
  tracer: Tracer;
}

const APP_DEPENDENCIES = Symbol("APP_DEPENDENCIES");

@Controller("health")
class HealthController {
  constructor(
    @Inject(APP_DEPENDENCIES) private readonly dependencies: AppDependencies,
  ) {}

  @Get("live")
  live() {
    return { status: "ok" };
  }

  @Get("ready")
  async ready() {
    try {
      await this.dependencies.checkReadiness();
      return { status: "ready" };
    } catch {
      this.dependencies.logger.warn(
        { code: "POSTGRES_NOT_READY" },
        "Readiness probe failed",
      );
      throw new ServiceUnavailableException({ status: "unavailable" });
    }
  }
}

@Module({ controllers: [HealthController] })
class HealthModule {}

export async function createApp(
  dependencies: AppDependencies,
): Promise<INestApplication> {
  const app = await NestFactory.create(
    {
      module: HealthModule,
      providers: [{ provide: APP_DEPENDENCIES, useValue: dependencies }],
    },
    { logger: false, abortOnError: false },
  );
  app.use(requestTelemetry(dependencies.tracer, dependencies.logger));
  await app.init();
  return app;
}
