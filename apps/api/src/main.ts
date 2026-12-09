import { createApp } from "./app";
import { createRuntime } from "./runtime";

async function main() {
  const runtime = createRuntime(process.env);
  const { config, logger } = runtime;

  try {
    const app = await createApp(runtime);
    await app.listen(config.port, config.host);
    logger.info({ port: config.port }, "API listening");
    runtime.startAssessments();

    const shutdown = async () => {
      try {
        await app.close();
      } finally {
        await runtime.close();
      }
    };

    const handleShutdown = () => {
      process.removeListener("SIGINT", handleShutdown);
      process.removeListener("SIGTERM", handleShutdown);
      void shutdown().catch(() => {
        logger.error({ code: "SHUTDOWN_FAILED" }, "Graceful shutdown failed");
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", handleShutdown);
    process.once("SIGTERM", handleShutdown);
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

void main().catch(() => {
  console.error(JSON.stringify({ level: "error", code: "STARTUP_FAILED" }));
  process.exitCode = 1;
});
