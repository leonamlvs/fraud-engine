import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import pino from "pino";
import request from "supertest";
import { expect, onTestFinished, test } from "vitest";
import { createApp } from "../src/app";
import { createPool, loadConfig } from "../src/runtime";
import { createTracing } from "../src/telemetry";

test("readiness succeeds against the standalone PostgreSQL service", async () => {
  const { databaseUrl } = loadConfig(process.env);
  const pool = createPool(databaseUrl);
  onTestFinished(() => pool.end());
  const exporter = new InMemorySpanExporter();
  const { tracer, provider } = createTracing("integration-api", exporter);
  onTestFinished(() => provider.shutdown());

  const app = await createApp({
    checkReadiness: () => pool.query("SELECT 1"),
    logger: pino({ enabled: false }),
    tracer,
  });
  onTestFinished(() => app.close());
  const http = request(app.getHttpServer());
  await http.get("/health/ready").expect(200, { status: "ready" });
  expect(exporter.getFinishedSpans()).toHaveLength(1);
});
