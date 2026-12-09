import { readFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { isAbsolute } from "node:path";

const scope = "service:context:read";
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

type ServiceContext = { integrationId: string; tenantId: string };
type Grant = ServiceContext & { clientId: string; subject: string };

type Decision =
  | { status: 200; body: ServiceContext }
  | { status: 401 | 403 | 404 | 503; body: { error: string } };

type AuthorizeService = (token: string) => Promise<Decision>;

const unauthorized = { status: 401, body: { error: "unauthorized" } } as const;
const forbidden = { status: 403, body: { error: "forbidden" } } as const;
const unavailable = {
  status: 503,
  body: { error: "authorization_unavailable" },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && identifier.test(value);
}

function isGrant(value: unknown): value is Grant {
  return (
    isRecord(value) &&
    Object.keys(value).length === 4 &&
    isIdentifier(value.clientId) &&
    isIdentifier(value.subject) &&
    isIdentifier(value.integrationId) &&
    isIdentifier(value.tenantId)
  );
}

async function readGrants(file: string): Promise<Grant[]> {
  const grants: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!Array.isArray(grants) || !grants.every(isGrant)) {
    throw new Error("Invalid local service grant registry");
  }
  if (new Set(grants.map((grant) => grant.clientId)).size !== grants.length) {
    throw new Error("Duplicate client in local service grant registry");
  }
  return grants;
}

export function createServiceAuthorizer(
  env: NodeJS.ProcessEnv,
  audience: string,
  requiredScope = scope,
): AuthorizeService | undefined {
  const issuer = env.SERVICE_AUTH_ISSUER;
  const grantsFile = env.SERVICE_AUTH_GRANTS_FILE;
  if (issuer === undefined && grantsFile === undefined) return undefined;

  const clientSecret = env.KEYCLOAK_API_CLIENT_SECRET;
  if (
    !issuer ||
    !URL.canParse(issuer) ||
    !grantsFile ||
    !isAbsolute(grantsFile) ||
    !clientSecret
  ) {
    throw new Error("Incomplete service authorization configuration");
  }
  const url = new URL(issuer);
  const localHttp =
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    env.NODE_ENV !== "production";
  if (
    (url.protocol !== "https:" && !localHttp) ||
    url.href !== issuer ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/realms\/[A-Za-z0-9_-]+$/.test(url.pathname)
  ) {
    throw new Error("Invalid service authorization issuer");
  }
  const endpoint = issuer + "/protocol/openid-connect/token/introspect";

  return async (token) => {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(1500),
        body: new URLSearchParams({
          client_id: audience,
          client_secret: clientSecret,
          token_type_hint: "access_token",
          token,
        }),
      });
      if (!response.ok) return unavailable;

      const claims: unknown = await response.json();
      if (!isRecord(claims) || typeof claims.active !== "boolean")
        return unavailable;
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      const now = Math.floor(Date.now() / 1000);
      if (
        !claims.active ||
        claims.typ !== "Bearer" ||
        claims.iss !== issuer ||
        !audiences.includes(audience) ||
        !Number.isSafeInteger(claims.exp) ||
        Number(claims.exp) <= now ||
        (claims.nbf !== undefined &&
          (!Number.isSafeInteger(claims.nbf) || Number(claims.nbf) > now)) ||
        !isIdentifier(claims.client_id) ||
        !isIdentifier(claims.sub)
      )
        return unauthorized;

      if (
        typeof claims.scope !== "string" ||
        !claims.scope.split(" ").includes(requiredScope)
      ) {
        return forbidden;
      }
      const grant = (await readGrants(grantsFile)).find(
        (entry) =>
          entry.clientId === claims.client_id && entry.subject === claims.sub,
      );
      if (!grant) return forbidden;
      return {
        status: 200,
        body: { integrationId: grant.integrationId, tenantId: grant.tenantId },
      };
    } catch {
      return unavailable;
    }
  };
}

export async function listRegisteredIntegrations(file: string) {
  return (await readGrants(file)).map(({ tenantId, integrationId }) => ({
    tenantId,
    integrationId,
  }));
}

export async function serviceContext(
  authorize: AuthorizeService | undefined,
  headers: IncomingHttpHeaders,
): Promise<Decision> {
  if (!authorize) return { status: 404, body: { error: "not_found" } };

  const authorization = headers.authorization;
  const token = authorization?.match(
    /^Bearer ([A-Za-z0-9._~+/=-]{1,8192})$/i,
  )?.[1];
  if (!token) return unauthorized;

  if (
    headers["x-tenant-id"] !== undefined ||
    headers["x-integration-id"] !== undefined ||
    headers["x-demo-context"] !== undefined
  )
    return forbidden;

  return authorize(token);
}

export type { AuthorizeService };
