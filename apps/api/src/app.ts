import "reflect-metadata";
import type { IncomingHttpHeaders } from "node:http";
import {
  Controller,
  Get,
  Header,
  Headers,
  HttpException,
  Inject,
  Module,
  Res,
  ServiceUnavailableException,
  type INestApplication,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { Tracer } from "@opentelemetry/api";
import type { Response } from "express";
import type { Logger } from "pino";
import { serviceContext, type AuthorizeService } from "./service-auth";
import { requestTelemetry } from "./telemetry";

export interface AppDependencies {
  checkReadiness: () => Promise<unknown>;
  logger: Logger;
  tracer: Tracer;
  authorizeService?: AuthorizeService;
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

@Controller("internal")
class ServiceContextController {
  constructor(
    @Inject(APP_DEPENDENCIES) private readonly dependencies: AppDependencies,
  ) {}

  @Get("service-context")
  @Header("Cache-Control", "no-store")
  async read(
    @Headers() headers: IncomingHttpHeaders,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await serviceContext(
      this.dependencies.authorizeService,
      headers,
    );
    if (result.status === 401) response.set("WWW-Authenticate", "Bearer");
    if (result.status !== 200)
      throw new HttpException(result.body, result.status);
    return result.body;
  }
}

@Module({ controllers: [HealthController, ServiceContextController] })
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
