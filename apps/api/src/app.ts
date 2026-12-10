import "reflect-metadata";
import type { IncomingHttpHeaders } from "node:http";
import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpException,
  HttpCode,
  Inject,
  Module,
  Param,
  Post,
  Query,
  Res,
  ServiceUnavailableException,
  type INestApplication,
  type ArgumentsHost,
} from "@nestjs/common";
import { BaseExceptionFilter, NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { Tracer } from "@opentelemetry/api";
import type { Request, Response } from "express";
import type { Logger } from "pino";
import { serviceContext, type AuthorizeService } from "./service-auth";
import { requestTelemetry } from "./telemetry";
import {
  AssessmentProblem,
  invalid,
  isIdentifier,
  isRecord,
  parseAssessment,
  parseVersion,
  uuid,
} from "./assessments/input";
import type { AssessmentStore } from "./assessments/store";
import { AssessmentIdempotencyConflict } from "./persistence/assessment-acceptance";

export interface AppDependencies {
  checkReadiness: () => Promise<unknown>;
  logger: Logger;
  tracer: Tracer;
  authorizeService?: AuthorizeService;
  assessmentAccess?: {
    read: AuthorizeService | undefined;
    write: AuthorizeService | undefined;
    cancel?: AuthorizeService;
  };
  assessments?: AssessmentStore;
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

async function assessmentContext(
  dependencies: AppDependencies,
  action: "read" | "write" | "cancel",
  headers: IncomingHttpHeaders,
) {
  const authorizer = dependencies.assessmentAccess?.[action];
  const store = dependencies.assessments;
  if (!authorizer || !store)
    throw new AssessmentProblem(503, "ASSESSMENT_UNAVAILABLE");
  const result = await serviceContext(authorizer, headers);
  if (result.status === 401)
    throw new AssessmentProblem(401, "UNAUTHENTICATED");
  if (result.status === 503)
    throw new AssessmentProblem(503, "ASSESSMENT_UNAVAILABLE");
  if (result.status !== 200 || !uuid.test(result.body.tenantId))
    throw new AssessmentProblem(403, "FORBIDDEN");
  return {
    store,
    scope: {
      ...result.body,
      tenantId: result.body.tenantId.toLowerCase(),
      demo: null,
    },
  };
}

@Controller("v1/assessments")
class AssessmentsController {
  constructor(
    @Inject(APP_DEPENDENCIES) private readonly dependencies: AppDependencies,
  ) {}

  @Post()
  @Header("Cache-Control", "no-store")
  @HttpCode(202)
  async create(@Headers() headers: IncomingHttpHeaders, @Body() body: unknown) {
    const { scope, store } = await assessmentContext(
      this.dependencies,
      "write",
      headers,
    );
    const key = headers["idempotency-key"];
    if (!isIdentifier(key)) throw invalid();
    return store.create(scope, key, parseAssessment(body));
  }

  @Get()
  @Header("Cache-Control", "no-store")
  async lookup(
    @Headers() headers: IncomingHttpHeaders,
    @Query() query: unknown,
  ) {
    const { scope, store } = await assessmentContext(
      this.dependencies,
      "read",
      headers,
    );
    if (
      !isRecord(query) ||
      Object.keys(query).length !== 2 ||
      !isIdentifier(query.externalOrderId)
    )
      throw invalid();
    const found = await store.read(scope, {
      externalOrderId: query.externalOrderId,
      orderVersion: parseVersion(query.orderVersion),
    });
    if (!found) throw new AssessmentProblem(404, "ASSESSMENT_NOT_FOUND");
    return found;
  }

  @Get(":id")
  @Header("Cache-Control", "no-store")
  async read(@Headers() headers: IncomingHttpHeaders, @Param("id") id: string) {
    const { scope, store } = await assessmentContext(
      this.dependencies,
      "read",
      headers,
    );
    if (!isIdentifier(id)) throw invalid();
    const found = uuid.test(id)
      ? await store.read(scope, { id: id.toLowerCase() })
      : undefined;
    if (!found) throw new AssessmentProblem(404, "ASSESSMENT_NOT_FOUND");
    return found;
  }
}

@Controller("internal/assessments")
class AssessmentCancellationController {
  constructor(
    @Inject(APP_DEPENDENCIES) private readonly dependencies: AppDependencies,
  ) {}

  @Post(":id/cancel")
  @Header("Cache-Control", "no-store")
  @HttpCode(204)
  async cancel(
    @Headers() headers: IncomingHttpHeaders,
    @Param("id") id: string,
  ) {
    const { scope, store } = await assessmentContext(
      this.dependencies,
      "cancel",
      headers,
    );
    if (!uuid.test(id) || !(await store.cancel(scope, id.toLowerCase())))
      throw new AssessmentProblem(404, "ASSESSMENT_NOT_FOUND");
  }
}

@Module({
  controllers: [
    HealthController,
    ServiceContextController,
    AssessmentsController,
    AssessmentCancellationController,
  ],
})
class HealthModule {}

export async function createApp(
  dependencies: AppDependencies,
): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(
    {
      module: HealthModule,
      providers: [{ provide: APP_DEPENDENCIES, useValue: dependencies }],
    },
    { logger: false, abortOnError: false },
  );
  app.use(requestTelemetry(dependencies.tracer, dependencies.logger));
  app.useBodyParser("json", { limit: "16kb", inflate: false });
  const base = new BaseExceptionFilter(app.getHttpAdapter());
  app.useGlobalFilters({
    catch(error: unknown, host: ArgumentsHost) {
      const http = host.switchToHttp();
      const request = http.getRequest<Request>();
      if (!/^\/(?:v1|internal)\/assessments(?:\/|$)/i.test(request.path))
        return base.catch(error, host);
      const response = http.getResponse<Response>();
      let problem = error;
      if (error instanceof AssessmentIdempotencyConflict) {
        problem = new AssessmentProblem(409, "ASSESSMENT_CONFLICT");
      } else if (error instanceof HttpException) {
        const status = error.getStatus();
        if (status === 413)
          problem = new AssessmentProblem(413, "PAYLOAD_TOO_LARGE");
        else if (status === 400 || status === 415) problem = invalid();
        else if (status === 404)
          problem = new AssessmentProblem(404, "ASSESSMENT_NOT_FOUND");
      }
      if (!(problem instanceof AssessmentProblem)) {
        dependencies.logger.warn(
          { code: "ASSESSMENT_UNAVAILABLE" },
          "Assessment operation failed",
        );
        problem = new AssessmentProblem(503, "ASSESSMENT_UNAVAILABLE");
      }
      const { status, code } = problem as AssessmentProblem;
      response.set("Cache-Control", "no-store");
      if (status === 401) response.set("WWW-Authenticate", "Bearer");
      response.status(status).json({ code });
    },
  });
  await app.init();
  return app;
}
