import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  test,
  onTestFinished,
} from "vitest";
import { createApp, type AppDependencies } from "../src/app";
import { createRuntime, serviceName } from "../src/runtime";
import { createServiceAuthorizer } from "../src/service-auth";

const issuer =
  "http://127.0.0.1:" +
  (process.env.KEYCLOAK_PORT ?? "8182") +
  "/realms/fraud-engine-local";
const contextPath = "/internal/service-context";
const scope = "service:context:read";
const clientA = "fraud-engine-service-a";
const clientB = "fraud-engine-service-b";

async function createTestApi(dependencies: AppDependencies) {
  const app = await createApp(dependencies);
  return { http: request(app.getHttpServer()), close: () => app.close() };
}

async function issueToken(
  clientId: string,
  clientSecret: string | undefined,
  scopes: string,
) {
  assert(clientSecret, "Local Keycloak service secret is required");
  const result = await fetch(issuer + "/protocol/openid-connect/token", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      scope: scopes,
    }),
  });
  assert(
    result.status === 200,
    "Keycloak client credentials token request failed",
  );
  const body = (await result.json()) as { access_token?: string };
  assert(typeof body.access_token === "string", "Access token missing");
  return body.access_token;
}

function issuedSubject(token: string): string {
  // Fixture setup only. The API authenticates against Keycloak.
  const encoded = token.split(".")[1];
  assert(encoded, "Keycloak did not issue a JWT access token");
  const decoded = JSON.parse(
    Buffer.from(encoded, "base64url").toString("utf8"),
  ) as { sub?: string };
  assert(typeof decoded.sub === "string", "Issued subject missing");
  return decoded.sub;
}

let directory: string | undefined;
let grantsFile: string;
let env: NodeJS.ProcessEnv;
let runtime: ReturnType<typeof createRuntime> | undefined;
let api: Awaited<ReturnType<typeof createTestApi>> | undefined;
let tokens: [string, string, string, string];
let grants: {
  clientId: string;
  subject: string;
  integrationId: string;
  tenantId: string;
}[];

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "service-context-"));
  grantsFile = join(directory, "grants.json");
  env = {
    ...process.env,
    DATABASE_URL: "postgresql://127.0.0.1/example",
    SERVICE_AUTH_ISSUER: issuer,
    SERVICE_AUTH_GRANTS_FILE: grantsFile,
  };
  tokens = await Promise.all([
    issueToken(
      clientA,
      process.env.KEYCLOAK_SERVICE_A_SECRET,
      "identity-audience " + scope,
    ),
    issueToken(
      clientB,
      process.env.KEYCLOAK_SERVICE_B_SECRET,
      "identity-audience " + scope,
    ),
    issueToken(
      clientA,
      process.env.KEYCLOAK_SERVICE_A_SECRET,
      "web-audience " + scope,
    ),
    issueToken(
      clientA,
      process.env.KEYCLOAK_SERVICE_A_SECRET,
      "identity-audience",
    ),
  ]);
  grants = [
    {
      clientId: clientA,
      subject: issuedSubject(tokens[0]),
      integrationId: "integration-a",
      tenantId: "tenant-a",
    },
    {
      clientId: clientB,
      subject: issuedSubject(tokens[1]),
      integrationId: "integration-b",
      tenantId: "tenant-b",
    },
  ];
  runtime = createRuntime(env);
  api = await createTestApi(runtime);
}, 15000);

beforeEach(async () => {
  await writeFile(grantsFile, JSON.stringify(grants));
});

afterAll(async () => {
  try {
    await api?.close();
    await runtime?.close();
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

function getContext(token?: string) {
  assert(api);
  const result = api.http.get(contextPath);
  return token === undefined
    ? result
    : result.set("Authorization", "Bearer " + token);
}

test("two service accounts receive only their registered contexts", async () => {
  await getContext(tokens[0])
    .expect(200, { integrationId: "integration-a", tenantId: "tenant-a" })
    .expect("Cache-Control", "no-store");
  await getContext(tokens[1]).expect(200, {
    integrationId: "integration-b",
    tenantId: "tenant-b",
  });
});

test("invalid authentication and missing scope are denied", async () => {
  await getContext()
    .expect(401, { error: "unauthorized" })
    .expect("WWW-Authenticate", "Bearer");
  await getContext("invalid").expect(401, { error: "unauthorized" });
  await getContext(tokens[2]).expect(401, { error: "unauthorized" });
  await getContext(tokens[3]).expect(403, { error: "forbidden" });
});

test("tenant, integration and demo header overrides are denied", async () => {
  for (const header of ["X-Tenant-Id", "X-Integration-Id", "X-Demo-Context"]) {
    await getContext(tokens[0])
      .set(header, "client-supplied")
      .expect(403, { error: "forbidden" });
  }
});

test("grant revocation takes effect for the same token and preserves the other account", async () => {
  await getContext(tokens[0]).expect(200);
  await writeFile(grantsFile, JSON.stringify(grants.slice(1)));
  await getContext(tokens[0]).expect(403, { error: "forbidden" });
  await getContext(tokens[1]).expect(200);
  await writeFile(grantsFile, JSON.stringify(grants));
  await getContext(tokens[0]).expect(200);
});

test("corrupt or mismatched grants fail closed", async () => {
  await writeFile(
    grantsFile,
    JSON.stringify([{ ...grants[0], subject: "wrong-subject" }]),
  );
  await getContext(tokens[0]).expect(403, { error: "forbidden" });
  await writeFile(grantsFile, JSON.stringify([grants[0], grants[0]]));
  await getContext(tokens[0]).expect(503, {
    error: "authorization_unavailable",
  });
  await writeFile(grantsFile, "corrupted");
  await getContext(tokens[0]).expect(503, {
    error: "authorization_unavailable",
  });
});

test("introspection failure returns a generic 503", async () => {
  assert(runtime);
  const unavailableServer = createServer((_request, response) => {
    response.writeHead(503).end();
  });
  unavailableServer.listen(0, "127.0.0.1");
  await once(unavailableServer, "listening");
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        unavailableServer.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = unavailableServer.address();
  assert(address && typeof address !== "string");
  const failing = await createTestApi({
    ...runtime,
    authorizeService: createServiceAuthorizer(
      {
        ...env,
        SERVICE_AUTH_ISSUER:
          "http://127.0.0.1:" + address.port + "/realms/unavailable",
      },
      serviceName,
    ),
  });
  onTestFinished(() => failing.close());
  const response = await failing.http
    .get(contextPath)
    .set("Authorization", "Bearer synthetic")
    .expect(503);
  expect(response.body).toEqual({ error: "authorization_unavailable" });
});

test("the context endpoint is disabled without explicit configuration", async () => {
  assert(runtime);
  const disabled = await createTestApi({
    ...runtime,
    authorizeService: undefined,
  });
  onTestFinished(() => disabled.close());
  await disabled.http
    .get(contextPath)
    .set("Authorization", "Bearer synthetic")
    .expect(404, { error: "not_found" });
});
