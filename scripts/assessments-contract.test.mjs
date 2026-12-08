import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const root = new URL("../contracts/", import.meta.url);
const read = (name) => readFileSync(new URL(name, root), "utf8");
const fixture = (name) => JSON.parse(read("fixtures/v1/" + name + ".json"));
const specPath = "openapi/v1/assessments.openapi.json";
const spec = JSON.parse(read(specPath));
const schema = JSON.parse(read("openapi/v1/assessments.schema.json"));
const ajv = new Ajv2020({ strict: true });
addFormats(ajv, ["date-time"]);
ajv.addSchema(schema);
const validate = (name) =>
  ajv.compile({ $ref: schema.$id + "#/$defs/" + name });

const create = validate("CreateAssessment");
const accepted = validate("Accepted");
const assessmentView = validate("AssessmentView");
const callback = validate("RiskCallback");
const error = validate("Error");

function validCreate(raw) {
  if (Buffer.byteLength(raw, "utf8") > 16 * 1024) return false;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!create(data)) return false;

  const ids = new Set(data.payments.map((payment) => payment.paymentId));
  const total = data.payments.reduce(
    (sum, payment) => sum + BigInt(payment.amountMinor),
    0n,
  );
  return ids.size === data.payments.length && total === BigInt(data.totalMinor);
}

test("OpenAPI 3.1 resolves offline and connects the published schemas to its HTTP operations", async () => {
  await SwaggerParser.validate(fileURLToPath(new URL(specPath, root)), {
    resolve: { http: false },
  });
  const paths = spec.paths;
  const creation = paths["/v1/assessments"].post;
  const json = (content) => content["application/json"].schema;
  assert.equal(
    json(creation.requestBody.content).$ref,
    "./assessments.schema.json#/$defs/CreateAssessment",
  );
  assert.equal(
    json(creation.responses["202"].content).$ref,
    "./assessments.schema.json#/$defs/Accepted",
  );
  for (const get of [
    paths["/v1/assessments"].get,
    paths["/v1/assessments/{id}"].get,
  ]) {
    assert.equal(
      json(get.responses["200"].content).$ref,
      "./assessments.schema.json#/$defs/AssessmentView",
    );
  }
  assert.equal(
    spec.components.schemas.RiskCallback.$ref,
    "./assessments.schema.json#/$defs/RiskCallback",
  );
  const conflictResponse = json(creation.responses["409"].content);
  const conflictCode = conflictResponse.allOf[1].properties.code.const;
  assert.equal(fixture("conflict").code, conflictCode);
});

test("v1 request validates shape and monetary invariants", () => {
  assert.equal(validCreate(read("fixtures/v1/create.json")), true);
  const good = fixture("create");
  const check = (body) => validCreate(JSON.stringify(body));
  const pix = good.payments[0];
  const card = good.payments[1];
  const cardWithoutRef = {
    paymentId: card.paymentId,
    method: "CARD",
    amountMinor: card.amountMinor,
  };
  for (const bad of [
    { ...good, schemaVersion: 2 },
    { ...good, requestId: null },
    { ...good, currency: "USD" },
    { ...good, tenantId: "tenant-from-client" },
    { ...good, context: { deviceRef: null } },
    { ...good, context: { ordersLastHour: 5 } },
    { ...good, payments: [pix, cardWithoutRef] },
    { ...good, payments: [pix, { ...card, method: "PIX" }] },
    { ...good, payments: [pix, { ...card, paymentId: pix.paymentId }] },
    { ...good, payments: [pix, { ...card, amountMinor: 0 }] },
    { ...good, totalMinor: good.totalMinor + 1 },
    { ...good, totalMinor: Number.MAX_SAFE_INTEGER + 1 },
    {
      ...good,
      payments: [
        { ...pix, amountMinor: Number.MAX_SAFE_INTEGER },
        { ...card, amountMinor: 1 },
      ],
      totalMinor: Number.MAX_SAFE_INTEGER,
    },
  ]) {
    assert.equal(check(bad), false, JSON.stringify(bad));
  }
  const optionalSignals = fixture("create");
  delete optionalSignals.context;
  assert.equal(check(optionalSignals), true);
  assert.equal(
    validCreate(" ".repeat(16 * 1024) + JSON.stringify(good)),
    false,
  );
});

test("acceptance, lookup and error fixtures match the wire schema", () => {
  assert.equal(accepted(fixture("accepted")), true);
  assert.equal(error(fixture("conflict")), true);
  const pending = fixture("pending");
  assert.equal(assessmentView(pending), true);
  assert.equal(assessmentView({ ...pending, decisionVersion: 1 }), false);
  const complete = fixture("completed");
  assert.equal(assessmentView(complete), true);
  assert.equal(
    assessmentView({ ...complete, demoSessionId: "session-001" }),
    false,
  );
});

test("callback fixtures enforce result state, reason and public fields", () => {
  for (const name of [
    "callback-review",
    "callback-approve",
    "callback-error",
    "callback-cancelled",
  ]) {
    assert.equal(callback(fixture(name)), true, name);
  }
  assert.equal(callback(fixture("callback-incompatible")), false);
  const cancelled = fixture("callback-cancelled");
  assert.equal(
    callback({ ...cancelled, reasonCodes: ["ASSESSMENT_ERROR"] }),
    false,
  );
  assert.equal(callback({ ...cancelled, decisionVersion: 0 }), false);
  assert.equal(
    callback({ ...cancelled, occurredAt: "2026-02-31T20:00:00Z" }),
    false,
  );
  assert.equal(
    callback({ ...cancelled, occurredAt: "2026-11-30T17:00:00-03:00" }),
    false,
  );
  assert.equal(callback({ ...cancelled, internalScore: 90 }), false);
});
