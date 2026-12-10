import type { evaluate } from "../assessments/policy";

type Signals = Readonly<Record<keyof Parameters<typeof evaluate>[1], number>>;
type Label = "FRAUD" | "LEGITIMATE";

export const maxSimulationSeed = 0xffff_ffff;
export const maxSimulationSize = 10_000;
export const defaultSimulationSeed = 42;

export function createSyntheticDataset(
  seed = defaultSimulationSeed,
  size = maxSimulationSize,
) {
  if (!Number.isInteger(seed) || seed < 0 || seed > maxSimulationSeed)
    throw new RangeError("Seed must be an unsigned 32-bit integer");
  if (!Number.isInteger(size) || size < 1 || size > maxSimulationSize)
    throw new RangeError(
      `Dataset size must be an integer from 1 to ${maxSimulationSize}`,
    );

  // Keep the random sequence and generation order stable for this dataset version.
  let state = seed;
  const random = () => {
    state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
  const score = (risk: number) =>
    Math.round(Math.max(0, Math.min(100, risk + 65 * (random() - 0.5))));

  const inputs: Signals[] = [];
  const labels: Label[] = [];
  for (let index = 0; index < size; index++) {
    const risk = 100 * random();
    // A latent risk drives both the label and noisy observed signals. Each
    // observed risk band can contain both classes.
    labels.push(
      random() < 0.05 + 0.55 * (risk / 100) ** 2 ? "FRAUD" : "LEGITIMATE",
    );
    inputs.push({
      "features.ordersLastHour":
        1 + Math.round((risk / 100) * 5 + 3 * random()),
      "features.deviceScore": score(risk),
      "features.bureauScore": score(risk),
      "features.riskScore": score(risk),
    });
  }

  return {
    version: "synthetic-dataset-v1",
    seed,
    asOf: "2026-01-01T00:00:00.000Z",
    inputs,
    labels,
  } as const;
}
