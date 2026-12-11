import { createRuntime } from "./runtime";

async function main() {
  const runtime = createRuntime(process.env, "fraud-engine-assessment-worker");
  try {
    runtime.startAssessmentWorker();
    const stop = () => {
      process.removeListener("SIGTERM", stop);
      process.removeListener("SIGINT", stop);
      void runtime.close().catch(() => {
        runtime.logger.error(
          { code: "WORKER_SHUTDOWN_FAILED" },
          "Worker shutdown failed",
        );
        process.exitCode = 1;
      });
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

void main().catch(() => {
  console.error(
    JSON.stringify({ level: "error", code: "WORKER_STARTUP_FAILED" }),
  );
  process.exitCode = 1;
});
