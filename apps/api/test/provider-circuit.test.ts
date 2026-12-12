import assert from "node:assert/strict";
import { expect, test } from "vitest";
import {
  createProviderCircuit,
  type CircuitPermit,
} from "../src/assessments/provider-circuit";

const first = ["tenant-a", "shop", "session", "1"] as const;

function admit(permit: CircuitPermit) {
  assert("settle" in permit);
  return permit;
}

test("three failures open the scoped provider circuit and cooldown admits one recovery probe", () => {
  let time = 0;
  const check = createProviderCircuit(() => time);
  const late = admit(check(first, "bureau"));
  for (let attempt = 0; attempt < 3; attempt++)
    admit(check(first, "bureau")).settle("failed");
  late.settle("healthy");
  expect(check(first, "bureau")).toEqual({ retryAfterMs: 1000 });
  for (const scope of [
    ["tenant-b", "shop", "session", "1"],
    ["tenant-a", "other-shop", "session", "1"],
    ["tenant-a", "shop", "other-session", "1"],
    ["tenant-a", "shop", "session", "2"],
  ] as const)
    admit(check(scope, "bureau")).settle("healthy");
  admit(check(first, "device")).settle("healthy");

  time += 1000;
  const probe = admit(check(first, "bureau"));
  expect(check(first, "bureau")).toEqual({ retryAfterMs: 1 });
  probe.settle("failed");
  expect(check(first, "bureau")).toEqual({ retryAfterMs: 1000 });
  time += 1000;
  admit(check(first, "bureau")).settle("healthy");
  admit(check(first, "bureau")).settle("failed");
  admit(check(first, "bureau")).settle("aborted");
  expect(check(first, "bureau")).toHaveProperty("settle");
});
