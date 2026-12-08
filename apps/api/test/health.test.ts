import { Writable } from "node:stream";
import { context, propagation, trace } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import pino from "pino";
import request from "supertest";
import { afterEach, describe, expect, test, vi, onTestFinished } from "vitest";
import { createApp } from "../src/app";
import { createTracing } from "../src/telemetry";

describe("health endpoints", () => {
  afterEach(() => {
    context.disable();
    propagation.disable();
    trace.disable();
  });

  async function setup(checkReadiness = vi.fn(async () => undefined)) {
    const lines: string[] = [];
    const logger = pino(
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          lines.push(chunk.toString());
          callback();
        },
      }),
    );
    const exporter = new InMemorySpanExporter();
    const { provider, tracer } = createTracing("test-api", exporter);
    const app = await createApp({ checkReadiness, logger, tracer });
    const http = request(app.getHttpServer());
    onTestFinished(() => app.close());

    return { http, lines, exporter, provider };
  }

  test("liveness checks the process without calling PostgreSQL", async () => {
    const probe = vi.fn(async () => {
      throw new Error("database unavailable");
    });
    const { http, provider } = await setup(probe);
    try {
      await http.get("/health/live").expect(200, { status: "ok" });
      expect(probe).not.toHaveBeenCalled();
    } finally {
      await provider.shutdown();
    }
  });

  test("readiness exposes a stable error and keeps connection details out of logs", async () => {
    const probe = vi.fn(async () => {
      throw new Error("synthetic-secret");
    });
    const { http, lines, provider } = await setup(probe);
    try {
      await http.get("/health/ready").expect(503, { status: "unavailable" });
      expect(probe).toHaveBeenCalledOnce();
      expect(lines.join("")).toContain("POSTGRES_NOT_READY");
      expect(lines.join("")).not.toContain("synthetic-secret");
    } finally {
      await provider.shutdown();
    }
  });

  test("readiness emits a correlated log and span under an incoming trace", async () => {
    const { http, lines, exporter, provider } = await setup();
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    try {
      await http
        .get("/health/ready")
        .set("traceparent", `00-${traceId}-00f067aa0ba902b7-01`)
        .set("authorization", "Bearer synthetic-authorization")
        .expect(200, { status: "ready" });

      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(1);
      expect(spans[0]?.spanContext().traceId).toBe(traceId);
      expect(lines.join("")).toContain(`"traceId":"${traceId}"`);
      expect(lines.join("")).toContain(
        `"spanId":"${spans[0]?.spanContext().spanId}"`,
      );
      expect(lines.join("")).not.toContain("synthetic-authorization");
    } finally {
      await provider.shutdown();
    }
  });
});
