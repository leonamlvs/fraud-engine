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
  Req,
  Res,
  ServiceUnavailableException,
  type INestApplication,
  type ArgumentsHost,
} from "@nestjs/common";
import { BaseExceptionFilter, NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { Tracer } from "@opentelemetry/api";
import {
  json,
  urlencoded,
  type Request,
  type Response,
  type NextFunction,
} from "express";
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
import type { OperatorSession } from "./operator-session";
import type {
  createReviewAuthorization,
  ReviewCommand,
  ReviewDesk,
} from "./reviews/service";
import {
  policyRoles,
  type createPolicyAuthorization,
  type PolicyGovernance,
} from "./governance/service";
import { parsePolicyCommand, parsePolicyDraft } from "./governance/input";
import { parseSimulation, type Simulations } from "./simulations/service";
import { parseFeedback, parseFeedbackWindow } from "./feedback/input";
import type { FeedbackStore } from "./feedback/store";
import type { AssessmentStore } from "./assessments/store";
import { AssessmentIdempotencyConflict } from "./persistence/assessment-acceptance";
import { DemoGenerationUnavailable } from "./persistence/demo-session";
import { policyDefinitionBytes } from "./assessments/policy";
import type { createCoordinatedDemo } from "./demo/coordinated";
import {
  parseOperationsWindow,
  type OperationsAnalytics,
} from "./analytics/operations";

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
  operator?: OperatorSession;
  reviews?: {
    desk: ReviewDesk;
    authorize: ReturnType<typeof createReviewAuthorization>;
  };
  governance?: {
    store: PolicyGovernance;
    authorize: ReturnType<typeof createPolicyAuthorization>;
  };
  simulations?: Simulations;
  feedback?: { store: FeedbackStore; authorize?: AuthorizeService };
  operationsAnalytics?: OperationsAnalytics;
  coordinatedDemo?: ReturnType<typeof createCoordinatedDemo>;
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

async function integrationContext(
  authorizer: AuthorizeService,
  headers: IncomingHttpHeaders,
  unavailable: string,
) {
  const result = await serviceContext(authorizer, headers);
  if (result.status === 401)
    throw new AssessmentProblem(401, "UNAUTHENTICATED");
  if (result.status === 503) throw new AssessmentProblem(503, unavailable);
  if (result.status !== 200 || !uuid.test(result.body.tenantId))
    throw new AssessmentProblem(403, "FORBIDDEN");
  return {
    ...result.body,
    tenantId: result.body.tenantId.toLowerCase(),
    demo: null,
  };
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
  return {
    store,
    scope: await integrationContext(
      authorizer,
      headers,
      "ASSESSMENT_UNAVAILABLE",
    ),
  };
}

@Controller("v1/feedback")
class FeedbackController {
  constructor(
    @Inject(APP_DEPENDENCIES) private readonly dependencies: AppDependencies,
  ) {}

  @Post()
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async record(@Headers() headers: IncomingHttpHeaders, @Body() body: unknown) {
    const feedback = this.dependencies.feedback;
    if (!feedback?.authorize)
      throw new AssessmentProblem(503, "FEEDBACK_UNAVAILABLE");
    const scope = await integrationContext(
      feedback.authorize,
      headers,
      "FEEDBACK_UNAVAILABLE",
    );
    if (!isIdentifier(headers["idempotency-key"])) throw invalid();
    return feedback.store.record(
      scope,
      headers["idempotency-key"],
      parseFeedback(body),
    );
  }

  @Get("analytics")
  @Header("Cache-Control", "no-store")
  async analytics(
    @Headers() headers: IncomingHttpHeaders,
    @Query("days") days: unknown,
    @Query("maturityDays") maturityDays: unknown,
  ) {
    const feedback = this.dependencies.feedback;
    if (!feedback?.authorize)
      throw new AssessmentProblem(503, "FEEDBACK_UNAVAILABLE");
    const scope = await integrationContext(
      feedback.authorize,
      headers,
      "FEEDBACK_UNAVAILABLE",
    );
    return feedback.store.analytics(
      scope,
      parseFeedbackWindow(days, maturityDays),
    );
  }
}

@Controller("v1/admin/feedback")
class FeedbackAdminController {
  constructor(
    @Inject(APP_DEPENDENCIES) private readonly dependencies: AppDependencies,
  ) {}

  @Get()
  @Header("Cache-Control", "no-store")
  async analytics(
    @Req() request: Request,
    @Query("days") days: unknown,
    @Query("maturityDays") maturityDays: unknown,
  ) {
    const { operator, reviews, feedback } = this.dependencies;
    if (!operator || !reviews || !feedback)
      throw new AssessmentProblem(404, "FEEDBACK_NOT_FOUND");
    const authorization = await operator.authorize(request, ["risk-analyst"]);
    if ("status" in authorization) {
      const codes = {
        401: "OPERATOR_LOGIN_REQUIRED",
        403: "FEEDBACK_FORBIDDEN",
        503: "FEEDBACK_UNAVAILABLE",
      };
      throw new AssessmentProblem(
        authorization.status,
        codes[authorization.status],
      );
    }
    const scope = await reviews.authorize(authorization.subject);
    return feedback.store.analytics(
      scope,
      parseFeedbackWindow(days, maturityDays),
    );
  }
}

@Controller("v1/admin/analytics")
class OperationsAnalyticsController {
  constructor(
    @Inject(APP_DEPENDENCIES) private readonly dependencies: AppDependencies,
  ) {}

  @Get()
  @Header("Cache-Control", "no-store")
  async report(@Req() request: Request, @Query() query: unknown) {
    const { operator, reviews, operationsAnalytics } = this.dependencies;
    if (!operator || !reviews || !operationsAnalytics)
      throw new AssessmentProblem(404, "ANALYTICS_NOT_FOUND");
    const authorization = await operator.authorize(request, ["risk-analyst"]);
    if ("status" in authorization) {
      const codes = {
        401: "OPERATOR_LOGIN_REQUIRED",
        403: "ANALYTICS_FORBIDDEN",
        503: "ANALYTICS_UNAVAILABLE",
      };
      throw new AssessmentProblem(
        authorization.status,
        codes[authorization.status],
      );
    }
    const scope = await reviews.authorize(authorization.subject);
    return operationsAnalytics(scope, parseOperationsWindow(query));
  }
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

@Controller("internal/demo/coordinated/sessions/:sessionId")
class CoordinatedDemoController {
  constructor(
    @Inject(APP_DEPENDENCIES) private readonly dependencies: AppDependencies,
  ) {}

  private demo() {
    if (!this.dependencies.coordinatedDemo)
      throw new AssessmentProblem(404, "DEMO_UNAVAILABLE");
    return this.dependencies.coordinatedDemo;
  }

  @Post("expire")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  expire(
    @Headers() headers: IncomingHttpHeaders,
    @Param("sessionId") sessionId: string,
  ) {
    return this.demo().expire(headers, sessionId);
  }

  @Post("reset/:phase")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  phase(
    @Headers() headers: IncomingHttpHeaders,
    @Param("sessionId") sessionId: string,
    @Param("phase") phase: string,
    @Body() input: unknown,
  ) {
    return this.demo().phase(headers, sessionId, phase, input);
  }

  @Post("generations/:generation/assessments")
  @HttpCode(202)
  @Header("Cache-Control", "no-store")
  async create(
    @Headers() headers: IncomingHttpHeaders,
    @Param("sessionId") sessionId: string,
    @Param("generation") generation: string,
    @Body() input: unknown,
  ) {
    const demo = this.demo();
    const scope = await demo.scope(headers, sessionId, generation);
    const key = headers["idempotency-key"];
    if (!isIdentifier(key)) throw invalid();
    return demo.assessments.create(scope, key, parseAssessment(input));
  }

  @Post("generations/:generation/policy-comparison")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async comparePolicies(
    @Headers() headers: IncomingHttpHeaders,
    @Param("sessionId") sessionId: string,
    @Param("generation") generation: string,
    @Body() input: unknown,
  ) {
    const demo = this.demo();
    const scope = await demo.scope(headers, sessionId, generation);
    return demo.comparePolicies(
      { tenantId: scope.tenantId, ...scope.demo },
      input,
    );
  }

  @Post("generations/:generation/policy-governance")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async exerciseGovernance(
    @Headers() headers: IncomingHttpHeaders,
    @Param("sessionId") sessionId: string,
    @Param("generation") generation: string,
    @Body() input: unknown,
  ) {
    const demo = this.demo();
    const scope = await demo.scope(headers, sessionId, generation);
    return demo.exerciseGovernance(
      { tenantId: scope.tenantId, ...scope.demo },
      input,
    );
  }

  @Post("generations/:generation/dispute-feedback")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async exerciseDispute(
    @Headers() headers: IncomingHttpHeaders,
    @Param("sessionId") sessionId: string,
    @Param("generation") generation: string,
    @Body() input: unknown,
  ) {
    const demo = this.demo();
    return demo.exerciseDispute(
      await demo.scope(headers, sessionId, generation),
      input,
    );
  }

  @Get("generations/:generation/assessments/:id")
  @Header("Cache-Control", "no-store")
  async read(
    @Headers() headers: IncomingHttpHeaders,
    @Param("sessionId") sessionId: string,
    @Param("generation") generation: string,
    @Param("id") id: string,
  ) {
    const demo = this.demo();
    const scope = await demo.scope(headers, sessionId, generation);
    const found = uuid.test(id)
      ? await demo.assessments.read(scope, { id: id.toLowerCase() })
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

@Controller("v1/admin/review-cases")
class ReviewCasesController {
  constructor(
    @Inject(APP_DEPENDENCIES) private readonly dependencies: AppDependencies,
  ) {}

  private async authorized(request: Request, write = false) {
    const { operator, reviews } = this.dependencies;
    if (!operator || !reviews)
      throw new AssessmentProblem(404, "REVIEW_NOT_FOUND");
    if (write && !operator.sameOrigin(request))
      throw new AssessmentProblem(403, "REVIEW_FORBIDDEN");
    const result = await operator.authorize(request, ["risk-analyst"]);
    if ("status" in result) {
      const codes = {
        401: "OPERATOR_LOGIN_REQUIRED",
        403: "REVIEW_FORBIDDEN",
        503: "REVIEW_UNAVAILABLE",
      };
      throw new AssessmentProblem(result.status, codes[result.status]);
    }
    return {
      desk: reviews.desk,
      analyst: await reviews.authorize(result.subject),
    };
  }

  @Get()
  async list(
    @Req() req: Request,
    @Query("state") state: unknown,
    @Query("page") page: unknown,
  ) {
    const { desk, analyst } = await this.authorized(req);
    const filter = state ?? "ACTIVE";
    if (
      filter !== "OPEN" &&
      filter !== "CLAIMED" &&
      filter !== "RESOLVED" &&
      filter !== "CANCELLED" &&
      filter !== "ACTIVE" &&
      filter !== "ALL"
    )
      throw invalid();
    if (
      page !== undefined &&
      (typeof page !== "string" || !/^(?:[1-9]\d?|100)$/.test(page))
    )
      throw invalid();
    return desk.list(analyst, filter, page === undefined ? 1 : Number(page));
  }

  @Get(":id")
  async detail(@Req() req: Request, @Param("id") id: string) {
    const { desk, analyst } = await this.authorized(req);
    if (!uuid.test(id)) throw invalid();
    return desk.detail(analyst, id.toLowerCase());
  }

  @Post(":id/actions")
  @HttpCode(200)
  async change(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { desk, analyst } = await this.authorized(req, true);
    if (!uuid.test(id) || !isRecord(body)) throw invalid();
    const action = body.action;
    let command: ReviewCommand;
    if (action === "claim" && Object.keys(body).length === 1) {
      command = { action };
    } else {
      const fence = body.fence;
      if (
        typeof fence !== "number" ||
        !Number.isSafeInteger(fence) ||
        fence < 1
      )
        throw invalid();
      if (
        (action === "renew" || action === "release") &&
        Object.keys(body).length === 2
      )
        command = { action, fence };
      else if (
        action === "resolve" &&
        Object.keys(body).length === 4 &&
        (body.decision === "APPROVE" || body.decision === "DECLINE") &&
        typeof body.justification === "string" &&
        body.justification.trim().length > 0 &&
        body.justification.trim().length <= 500 &&
        !body.justification.includes("\u0000")
      )
        command = {
          action,
          fence,
          decision: body.decision,
          justification: body.justification.trim(),
        };
      else throw invalid();
    }
    return desk.change(analyst, id.toLowerCase(), command);
  }
}

async function policyActor(
  operator: OperatorSession,
  authorize: ReturnType<typeof createPolicyAuthorization>,
  request: Request,
  write: boolean,
) {
  if (write && !operator.sameOrigin(request))
    throw new AssessmentProblem(403, "POLICY_FORBIDDEN");
  const access = await operator.authorize(request, policyRoles);
  if ("status" in access) {
    const codes = {
      401: "OPERATOR_LOGIN_REQUIRED",
      403: "POLICY_FORBIDDEN",
      503: "POLICY_UNAVAILABLE",
    };
    throw new AssessmentProblem(access.status, codes[access.status]);
  }
  return authorize(access.subject, access.roles);
}

@Controller("v1/admin/policies")
class PolicyController {
  constructor(
    @Inject(APP_DEPENDENCIES) private readonly dependencies: AppDependencies,
  ) {}

  private async authorized(request: Request, write = false) {
    const { operator, governance } = this.dependencies;
    if (!operator || !governance)
      throw new AssessmentProblem(404, "POLICY_NOT_FOUND");
    return {
      store: governance.store,
      actor: await policyActor(operator, governance.authorize, request, write),
    };
  }

  @Get()
  async list(@Req() request: Request) {
    const { store, actor } = await this.authorized(request);
    return store.list(actor);
  }

  @Post("changes")
  async draft(@Req() request: Request, @Body() body: unknown) {
    const { store, actor } = await this.authorized(request, true);
    return store.draft(actor, parsePolicyDraft(body));
  }

  @Get("changes/:id")
  async detail(@Req() request: Request, @Param("id") id: string) {
    const { store, actor } = await this.authorized(request);
    if (!uuid.test(id)) throw invalid();
    return store.detail(actor, id.toLowerCase());
  }

  @Post("changes/:id/actions")
  @HttpCode(200)
  async change(
    @Req() request: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const { store, actor } = await this.authorized(request, true);
    if (!uuid.test(id)) throw invalid();
    return store.change(actor, id.toLowerCase(), parsePolicyCommand(body));
  }
}

@Controller("v1/simulations")
class SimulationsController {
  constructor(
    @Inject(APP_DEPENDENCIES) private readonly dependencies: AppDependencies,
  ) {}

  private async authorized(request: Request, run: boolean) {
    const { operator, governance, simulations } = this.dependencies;
    if (!operator || !governance || !simulations)
      throw new AssessmentProblem(404, "SIMULATION_NOT_FOUND");
    return {
      simulations,
      actor: await policyActor(operator, governance.authorize, request, run),
    };
  }

  @Get()
  async options(@Req() request: Request) {
    const { simulations, actor } = await this.authorized(request, false);
    return simulations.options(actor);
  }

  @Post()
  async run(@Req() request: Request, @Body() body: unknown) {
    const { simulations, actor } = await this.authorized(request, true);
    return simulations.run(actor, parseSimulation(body));
  }
}

@Module({
  controllers: [
    HealthController,
    ServiceContextController,
    AssessmentsController,
    AssessmentCancellationController,
    ReviewCasesController,
    PolicyController,
    SimulationsController,
    FeedbackController,
    FeedbackAdminController,
    OperationsAnalyticsController,
    CoordinatedDemoController,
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
    { logger: false, abortOnError: false, bodyParser: false },
  );
  app.use(requestTelemetry(dependencies.tracer, dependencies.logger));
  if (dependencies.operator) app.use("/admin", dependencies.operator.router);
  app.use(
    ["/v1/admin", "/v1/simulations"],
    (_request: Request, response: Response, next: NextFunction) => {
      response.set("Cache-Control", "no-store");
      next();
    },
  );
  const parseJson = json({ limit: "16kb", inflate: false });
  const parsePolicyJson = json({
    limit: policyDefinitionBytes + 4096,
    inflate: false,
  });
  app.use((request: Request, response: Response, next: NextFunction) => {
    const policyWrite =
      request.method === "POST" &&
      /^\/v1\/admin\/policies\/changes(?:\/[^/]+\/actions)?\/?$/i.test(
        request.path,
      );
    return (policyWrite ? parsePolicyJson : parseJson)(request, response, next);
  });
  app.use(urlencoded({ extended: true }));
  const base = new BaseExceptionFilter(app.getHttpAdapter());
  app.useGlobalFilters({
    catch(error: unknown, host: ArgumentsHost) {
      const http = host.switchToHttp();
      const request = http.getRequest<Request>();
      const simulationRoute = /^\/v1\/simulations(?:\/|$)/i.test(request.path);
      const feedbackRoute = /^\/v1\/(?:admin\/)?feedback(?:\/|$)/i.test(
        request.path,
      );
      const demoRoute = /^\/internal\/demo\/coordinated(?:\/|$)/i.test(
        request.path,
      );
      const analyticsRoute = /^\/v1\/admin\/analytics(?:\/|$)/i.test(
        request.path,
      );
      if (
        !simulationRoute &&
        !feedbackRoute &&
        !demoRoute &&
        !analyticsRoute &&
        !/^\/(?:v1\/admin\/(?:review-cases|policies)|(?:v1|internal)\/assessments)(?:\/|$)/i.test(
          request.path,
        )
      )
        return base.catch(error, host);
      const response = http.getResponse<Response>();
      const policyRoute = /^\/v1\/admin\/policies(?:\/|$)/i.test(request.path);
      let problem = error;
      if (error instanceof AssessmentIdempotencyConflict) {
        problem = new AssessmentProblem(409, "ASSESSMENT_CONFLICT");
      } else if (demoRoute && error instanceof DemoGenerationUnavailable) {
        problem = new AssessmentProblem(409, "DEMO_GENERATION_UNAVAILABLE");
      } else if (error instanceof HttpException) {
        const status = error.getStatus();
        if (status === 413)
          problem = new AssessmentProblem(413, "PAYLOAD_TOO_LARGE");
        else if (status === 400 || status === 415) problem = invalid();
        else if (status === 404)
          problem = new AssessmentProblem(
            404,
            analyticsRoute
              ? "ANALYTICS_NOT_FOUND"
              : feedbackRoute
                ? "FEEDBACK_NOT_FOUND"
                : simulationRoute
                  ? "SIMULATION_NOT_FOUND"
                  : policyRoute
                    ? "POLICY_NOT_FOUND"
                    : "ASSESSMENT_NOT_FOUND",
          );
      }
      if (!(problem instanceof AssessmentProblem)) {
        const code = analyticsRoute
          ? "ANALYTICS_UNAVAILABLE"
          : feedbackRoute
            ? "FEEDBACK_UNAVAILABLE"
            : simulationRoute
              ? "SIMULATION_UNAVAILABLE"
              : policyRoute
                ? "POLICY_UNAVAILABLE"
                : request.path.startsWith("/v1/admin/")
                  ? "REVIEW_UNAVAILABLE"
                  : "ASSESSMENT_UNAVAILABLE";
        dependencies.logger.warn({ code }, "Assessment operation failed");
        problem = new AssessmentProblem(503, code);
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
