import { randomBytes } from "node:crypto";
import { join } from "node:path";
import express, { type Request, type Response } from "express";
import * as oidc from "openid-client";

type Login = {
  verifier: string;
  state: string;
  nonce: string;
  expires: number;
};
type Session = {
  subject: string;
  token: string;
  idToken: string;
  expires: number;
};

export type OperatorAccess =
  { subject: string; roles: string[] } | { status: 401 | 403 | 503 };

function opaque() {
  return randomBytes(32).toString("base64url");
}

function cookie(request: Request, name: string) {
  const cookies = (request.headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim());
  const found = cookies.filter((part) => part.startsWith(name + "="));
  const value =
    found.length === 1 ? found[0]?.slice(name.length + 1) : undefined;
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}

function endpoint(value: string | undefined, local: boolean, origin: boolean) {
  if (!value || !URL.canParse(value))
    throw new Error("Invalid operator OIDC configuration");
  const url = new URL(value);
  const loopback =
    local && url.protocol === "http:" && url.hostname === "127.0.0.1";
  if (
    (!loopback && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (origin
      ? url.pathname !== "/"
      : !/^\/realms\/[A-Za-z0-9_-]+$/.test(url.pathname))
  )
    throw new Error("Invalid operator OIDC configuration");
  return url;
}

export function createOperatorSession(
  env: NodeJS.ProcessEnv,
  clientId: string,
  allowedRoles: readonly string[],
) {
  if (!env.ADMIN_PUBLIC_ORIGIN && !env.ADMIN_OIDC_ISSUER) return undefined;
  const local = env.NODE_ENV !== "production";
  const origin = endpoint(env.ADMIN_PUBLIC_ORIGIN, local, true);
  const issuer = endpoint(env.ADMIN_OIDC_ISSUER, local, false);
  const secret = env.KEYCLOAK_OPERATOR_CLIENT_SECRET;
  if (!secret) throw new Error("Operator OIDC client secret is required");
  const callback = new URL("/admin/auth/callback", origin);
  const panel = new URL("/admin/", origin);
  const loginName = clientId + "-login";
  const sessionName = clientId + "-session";
  const flags = {
    httpOnly: true,
    secure: origin.protocol === "https:",
    sameSite: "lax" as const,
    path: "/",
  };
  const pending = new Map<string, Login>();
  const sessions = new Map<string, Session>();
  let discovery: Promise<oidc.Configuration> | undefined;
  function configuration() {
    discovery ??= oidc
      .discovery(issuer, clientId, secret, oidc.ClientSecretPost(secret), {
        timeout: 3,
        ...(issuer.protocol === "http:"
          ? { execute: [oidc.allowInsecureRequests] }
          : {}),
      })
      .catch((error) => {
        discovery = undefined;
        throw error;
      });
    return discovery;
  }

  function refreshLimits() {
    const now = Date.now();
    for (const [key, entry] of pending)
      if (entry.expires <= now) pending.delete(key);
    for (const [key, entry] of sessions)
      if (entry.expires <= now) sessions.delete(key);
  }

  async function authorize(
    request: Request,
    requiredRoles = allowedRoles,
  ): Promise<OperatorAccess> {
    if (
      request.headers["x-demo-context"] !== undefined ||
      request.headers["x-tenant-id"] !== undefined ||
      request.headers["x-integration-id"] !== undefined
    )
      return { status: 403 };
    const id = cookie(request, sessionName);
    const session = id && sessions.get(id);
    if (!session || session.expires <= Date.now()) {
      if (id) sessions.delete(id);
      return { status: 401 };
    }
    try {
      const claims = await oidc.tokenIntrospection(
        await configuration(),
        session.token,
      );
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (
        !claims.active ||
        claims.sub !== session.subject ||
        claims.client_id !== clientId ||
        claims.iss !== issuer.href ||
        !audiences.includes(clientId) ||
        typeof claims.exp !== "number" ||
        claims.exp <= Math.floor(Date.now() / 1000)
      ) {
        if (id) sessions.delete(id);
        return { status: 401 };
      }
      const tokenRoles = claims.operator_roles;
      const roles = Array.isArray(tokenRoles)
        ? allowedRoles.filter((role) => tokenRoles.includes(role))
        : [];
      if (!requiredRoles.some((role) => roles.includes(role)))
        return { status: 403 };
      return { subject: session.subject, roles };
    } catch {
      return { status: 503 };
    }
  }

  const router = express.Router();
  router.use((_request, response, next) => {
    response.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
    });
    next();
  });

  const sameOrigin = (request: Request) =>
    request.get("Origin") === origin.origin;
  function reject(response: Response, status: 400 | 401 | 403 | 503) {
    response.status(status).json({
      code:
        status === 403
          ? "OPERATOR_FORBIDDEN"
          : status === 401
            ? "OPERATOR_LOGIN_REQUIRED"
            : status === 400
              ? "INVALID_OPERATOR_LOGIN"
              : "OPERATOR_UNAVAILABLE",
    });
  }

  router.get("/auth/login", async (request, response) => {
    try {
      refreshLimits();
      const previous = cookie(request, loginName);
      if (previous) pending.delete(previous);
      if (pending.size >= 128) {
        reject(response, 503);
        return;
      }
      const config = await configuration();
      const verifier = oidc.randomPKCECodeVerifier();
      const challenge = await oidc.calculatePKCECodeChallenge(verifier);
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const transaction = opaque();
      pending.set(transaction, {
        verifier,
        state,
        nonce,
        expires: Date.now() + 300_000,
      });
      response.cookie(loginName, transaction, { ...flags, maxAge: 300_000 });
      response.redirect(
        302,
        oidc.buildAuthorizationUrl(config, {
          redirect_uri: callback.href,
          scope: "openid",
          response_type: "code",
          code_challenge: challenge,
          code_challenge_method: "S256",
          state,
          nonce,
        }).href,
      );
    } catch {
      reject(response, 503);
    }
  });

  router.get("/auth/callback", async (request, response) => {
    const transaction = cookie(request, loginName);
    const login = transaction && pending.get(transaction);
    if (transaction) pending.delete(transaction);
    response.clearCookie(loginName, flags);
    if (!login || login.expires <= Date.now()) {
      reject(response, 400);
      return;
    }
    try {
      const result = new URL(callback);
      result.search = new URL(request.originalUrl, origin).search;
      const token = await oidc.authorizationCodeGrant(
        await configuration(),
        result,
        {
          pkceCodeVerifier: login.verifier,
          expectedState: login.state,
          expectedNonce: login.nonce,
        },
      );
      const subject = token.claims()?.sub;
      const ttl = Math.min(900_000, (token.expiresIn() ?? 0) * 1_000);
      if (!subject || !token.id_token || ttl <= 0) {
        reject(response, 401);
        return;
      }
      refreshLimits();
      const previous = cookie(request, sessionName);
      if (previous) sessions.delete(previous);
      if (sessions.size >= 128) {
        reject(response, 503);
        return;
      }
      const id = opaque();
      sessions.set(id, {
        subject,
        token: token.access_token,
        idToken: token.id_token,
        expires: Date.now() + ttl,
      });
      response.cookie(sessionName, id, { ...flags, maxAge: ttl });
      response.redirect(303, panel.href);
    } catch {
      reject(response, 400);
    }
  });

  router.post("/auth/logout", async (request, response) => {
    if (!sameOrigin(request)) {
      reject(response, 403);
      return;
    }
    const id = cookie(request, sessionName);
    const session = id && sessions.get(id);
    if (id) sessions.delete(id);
    response.clearCookie(sessionName, flags);
    if (!session) {
      response.json({ redirect: panel.href });
      return;
    }
    try {
      const redirect = oidc.buildEndSessionUrl(await configuration(), {
        id_token_hint: session.idToken,
        post_logout_redirect_uri: panel.href,
      });
      response.json({ redirect: redirect.href });
    } catch {
      response.json({ redirect: panel.href });
    }
  });

  router.get("/auth/session", async (request, response) => {
    const result = await authorize(request);
    if ("status" in result) {
      reject(response, result.status);
      return;
    }
    response.json({ authorized: true, roles: result.roles });
  });
  router.use(
    express.static(join(__dirname, "../../admin/dist"), {
      index: "index.html",
    }),
  );
  return { router, authorize, sameOrigin };
}

export type OperatorSession = NonNullable<
  ReturnType<typeof createOperatorSession>
>;
