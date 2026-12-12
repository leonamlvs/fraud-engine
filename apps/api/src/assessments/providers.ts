import { trace } from "@opentelemetry/api";
import type { ValidatedAssessment } from "../persistence/assessment-acceptance";
import { syntheticDeviceScore } from "./policy-v1";
import type { CircuitPermit } from "./provider-circuit";

export type ProviderConcurrency = 1 | 2 | 4;
export const defaultProviderConcurrency: ProviderConcurrency = 2;

export function providerConcurrency(
  value: string | undefined,
): ProviderConcurrency {
  if (value === undefined) return defaultProviderConcurrency;
  if (value === "1" || value === "2" || value === "4")
    return Number(value) as ProviderConcurrency;
  throw new Error("ASSESSMENT_PROVIDER_CONCURRENCY must be 1, 2, or 4");
}

type ProviderStatus =
  "OK" | "MISSING" | "INVALID" | "TIMEOUT" | "UNAVAILABLE" | "RATE_LIMITED";
type ProviderReply =
  | { status: "OK"; value: unknown }
  | { status: "MISSING" | "UNAVAILABLE" }
  | { status: "RATE_LIMITED"; retryAfterMs: number };
type Provider = {
  name: "device" | "bureau" | "risk";
  field: "features.deviceScore" | "features.bureauScore" | "features.riskScore";
  latencyMs: number;
  reply: (input: ValidatedAssessment, attempt: number) => ProviderReply;
};
export type ProviderAttempt = {
  provider: Provider["name"];
  version: string;
  field: Provider["field"];
  status: ProviderStatus;
  value: number | null;
  elapsedMs: number;
  retryAfterMs: number | null;
  circuitRetryAfterMs?: number;
};

export type ProviderContext = {
  signal: AbortSignal;
  expiresAt: number;
  attempt: number;
  canStart: () => Promise<boolean>;
  providerPermit?: (provider: Provider["name"]) => CircuitPermit;
};

const adapterVersion = "synthetic-v1";
const providerTimeoutMs = 120;
const providers: readonly Provider[] = [
  {
    name: "device",
    field: "features.deviceScore",
    latencyMs: 25,
    reply(input) {
      const value = syntheticDeviceScore(input.context?.deviceRef);
      return value === null ? { status: "MISSING" } : { status: "OK", value };
    },
  },
  {
    name: "bureau",
    field: "features.bureauScore",
    latencyMs: 40,
    reply(input, attempt) {
      switch (input.customerRef) {
        case "synthetic-bureau-unavailable":
          return { status: "UNAVAILABLE" };
        case "synthetic-bureau-invalid":
          return { status: "OK", value: "invalid" };
        case "synthetic-bureau-rate-limited":
          return { status: "RATE_LIMITED", retryAfterMs: 60_000 };
        case "synthetic-bureau-retry":
          if (attempt === 1)
            return { status: "RATE_LIMITED", retryAfterMs: 300 };
          break;
        case "synthetic-bureau-adverse":
          return { status: "OK", value: 55 };
      }
      return { status: "OK", value: 0 };
    },
  },
  {
    name: "risk",
    field: "features.riskScore",
    latencyMs: 55,
    reply(input) {
      const highRisk = input.payments.some(
        ({ instrumentRef }) => instrumentRef === "synthetic-risk-blocked",
      );
      return { status: "OK", value: highRisk ? 90 : 0 };
    },
  },
];

function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function lookup(
  provider: Provider,
  input: ValidatedAssessment,
  context: ProviderContext,
): Promise<ProviderAttempt> {
  const tracer = trace.getTracer("fraud-engine.assessments");
  return tracer.startActiveSpan(
    "assessment.provider",
    {
      attributes: {
        "provider.name": provider.name,
        "provider.version": adapterVersion,
      },
    },
    async (span): Promise<ProviderAttempt> => {
      const start = performance.now();
      const permit = context.providerPermit?.(provider.name);
      try {
        if (permit && "retryAfterMs" in permit) {
          span.setAttribute("provider.circuit_open", true);
          span.setAttribute("provider.status", "UNAVAILABLE");
          return {
            provider: provider.name,
            version: adapterVersion,
            field: provider.field,
            status: "UNAVAILABLE",
            value: null,
            elapsedMs: 0,
            retryAfterMs: null,
            circuitRetryAfterMs: permit.retryAfterMs,
          };
        }
        const latency =
          provider.name === "bureau" &&
          input.customerRef === "synthetic-bureau-timeout"
            ? providerTimeoutMs + 1
            : provider.latencyMs;
        const budget = Math.min(
          providerTimeoutMs,
          Math.floor(context.expiresAt - start),
        );
        if (budget <= 0) throw new Error("Provider budget exhausted");
        await wait(Math.min(latency, budget), context.signal);
        const reply =
          latency >= budget
            ? ({ status: "TIMEOUT" } as const)
            : provider.reply(input, context.attempt);
        const valid =
          reply.status === "OK" &&
          typeof reply.value === "number" &&
          Number.isInteger(reply.value) &&
          reply.value >= 0 &&
          reply.value <= 100;
        const status: ProviderStatus =
          reply.status === "OK" && !valid ? "INVALID" : reply.status;
        permit?.settle(
          status === "UNAVAILABLE" ||
            (status === "TIMEOUT" && budget === providerTimeoutMs)
            ? "failed"
            : status === "TIMEOUT"
              ? "aborted"
              : "healthy",
        );
        span.setAttribute("provider.status", status);
        return {
          provider: provider.name,
          version: adapterVersion,
          field: provider.field,
          status,
          value: valid ? (reply.value as number) : null,
          elapsedMs: Math.round(performance.now() - start),
          retryAfterMs:
            reply.status === "RATE_LIMITED" ? reply.retryAfterMs : null,
        };
      } finally {
        if (permit && "settle" in permit) permit.settle("aborted");
        span.end();
      }
    },
  );
}

export async function enrich(
  input: ValidatedAssessment,
  concurrency: ProviderConcurrency,
  context: ProviderContext,
  selection?: {
    fields: readonly Provider["field"][];
    save: (attempt: ProviderAttempt) => Promise<void>;
  },
) {
  const results: ProviderAttempt[] = [];
  const selected = selection
    ? providers.filter(({ field }) => selection.fields.includes(field))
    : providers;
  // A fixed order gives the policy the same inputs regardless of completion order.
  for (let offset = 0; offset < selected.length; offset += concurrency) {
    if (context.signal.aborted || performance.now() >= context.expiresAt) break;
    if (!(await context.canStart())) break;
    context.signal.throwIfAborted();
    if (performance.now() >= context.expiresAt) break;
    const group = selected.slice(offset, offset + concurrency);
    results.push(
      ...(await Promise.all(
        group.map(async (provider) => {
          const result = await lookup(provider, input, context);
          if (selection) await selection.save(result);
          return result;
        }),
      )),
    );
  }
  return { attempts: results, complete: results.length === selected.length };
}

export function providerField(name: ProviderAttempt["provider"]) {
  return providers.find(({ name: provider }) => provider === name)!.field;
}
