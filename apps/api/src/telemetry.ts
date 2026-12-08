import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Tracer,
} from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  SimpleSpanProcessor,
  type SpanExporter,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import type { RequestHandler } from "express";
import type { Logger } from "pino";

export function createTracing(serviceName: string, exporter?: SpanExporter) {
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": serviceName }),
    spanProcessors: exporter ? [new SimpleSpanProcessor(exporter)] : [],
  });
  provider.register();
  return { provider, tracer: provider.getTracer(serviceName) };
}

export function requestTelemetry(
  tracer: Tracer,
  logger: Logger,
): RequestHandler {
  return (request, response, next) => {
    const parent = propagation.extract(context.active(), request.headers);
    const span = tracer.startSpan(
      "http.request",
      { kind: SpanKind.SERVER },
      parent,
    );

    response.once("finish", () => {
      const statusCode = response.statusCode;
      span.setAttribute("http.response.status_code", statusCode);
      if (statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });

      const { traceId, spanId } = span.spanContext();
      logger.info(
        { traceId, spanId, correlationId: traceId, statusCode },
        "HTTP response",
      );
      span.end();
    });
    response.once("close", () => {
      if (response.writableFinished) return;
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: "response_closed",
      });
      span.end();
    });

    context.with(trace.setSpan(parent, span), next);
  };
}
