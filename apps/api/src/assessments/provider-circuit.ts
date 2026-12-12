const failureThreshold = 3;
const cooldownMs = 1000;
const idleMs = 30_000;
const capacity = 1024;

type Circuit = {
  failures: number;
  openUntil: number;
  active: number;
  touchedAt: number;
};

export type CircuitPermit =
  | { retryAfterMs: number }
  | { settle(result: "healthy" | "failed" | "aborted"): void };

export function createProviderCircuit(now = () => performance.now()) {
  const circuits = new Map<string, Circuit>();

  return (
    scope: readonly [
      tenant: string,
      integration: string,
      session: string,
      generation: string,
    ],
    provider: string,
  ): CircuitPermit => {
    const key = JSON.stringify([...scope, provider]);
    const startedAt = now();
    let circuit = circuits.get(key);
    if (!circuit) {
      if (circuits.size >= capacity) {
        for (const [oldKey, previous] of circuits) {
          if (
            !previous.active &&
            ((!previous.failures && !previous.openUntil) ||
              startedAt - previous.touchedAt >= idleMs)
          )
            circuits.delete(oldKey);
        }
        // Existing circuits keep their state. A new scope still uses the bounded provider lookup.
        if (circuits.size >= capacity) return { settle() {} };
      }
      circuit = { failures: 0, openUntil: 0, active: 0, touchedAt: startedAt };
      circuits.set(key, circuit);
    }
    const state = circuit;
    const isProbe = state.openUntil !== 0;
    if (isProbe && (state.openUntil > startedAt || state.active > 0))
      return {
        retryAfterMs: Math.max(1, Math.ceil(state.openUntil - startedAt)),
      };
    if (!isProbe && !state.active && startedAt - state.touchedAt >= idleMs)
      state.failures = 0;
    state.active++;
    let settled = false;
    return {
      settle(result) {
        if (settled) return;
        settled = true;
        state.active--;
        state.touchedAt = now();
        if (isProbe) {
          state.openUntil =
            result === "healthy" ? 0 : state.touchedAt + cooldownMs;
          if (result === "healthy") state.failures = 0;
        } else if (!state.openUntil && result !== "aborted") {
          state.failures = result === "healthy" ? 0 : state.failures + 1;
          if (state.failures >= failureThreshold)
            state.openUntil = state.touchedAt + cooldownMs;
        }
        if (!state.active && !state.failures && !state.openUntil)
          circuits.delete(key);
      },
    };
  };
}
