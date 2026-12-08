import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";

const product = "fraud-engine";
const port = process.env.KEYCLOAK_PORT ?? "8182";
assert(/^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535);
const origin = "http://127.0.0.1:" + port;
const issuer = origin + "/realms/" + product + "-local";
const webClient = product + "-web";
const audience = product + "-api";
const callback = "http://127.0.0.1:9876/oidc/callback";
const signedOut = "http://127.0.0.1:9876/oidc/signed-out";
const readScope = "identity:read";

function secret(name) {
  const value = process.env[name];
  assert(value && value.length >= 32, name + " must be generated for this run");
  return value;
}

const webSecret = secret("KEYCLOAK_WEB_CLIENT_SECRET");
const apiSecret = secret("KEYCLOAK_API_CLIENT_SECRET");
const password = secret("KEYCLOAK_SYNTHETIC_PASSWORD");

async function request(url, options = {}) {
  assert(new URL(url).origin === origin, "Only the loopback issuer is allowed");
  return fetch(url, {
    ...options,
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
}

async function form(url, fields, headers = {}) {
  return request(url, {
    method: "POST",
    headers,
    body: new URLSearchParams(fields),
  });
}

const discoveryResponse = await request(
  issuer + "/.well-known/openid-configuration",
);
assert(discoveryResponse.status === 200, "OIDC discovery failed");
const discovery = await discoveryResponse.json();
assert(discovery.issuer === issuer, "Unexpected issuer");
for (const key of [
  "authorization_endpoint",
  "token_endpoint",
  "introspection_endpoint",
  "end_session_endpoint",
]) {
  assert(
    typeof discovery[key] === "string" &&
      discovery[key].startsWith(issuer + "/protocol/openid-connect/"),
    "Unexpected " + key,
  );
}

async function authorizationCode(scopes) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const authorize = new URL(discovery.authorization_endpoint);
  authorize.search = new URLSearchParams({
    client_id: webClient,
    response_type: "code",
    redirect_uri: callback,
    scope: scopes,
    state,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  const jar = new Map();
  const trackCookies = (response) => {
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";", 1)[0];
      jar.set(pair.slice(0, pair.indexOf("=")), pair);
    }
  };
  const cookie = () => [...jar.values()].join("; ");

  const loginPage = await request(authorize);
  assert(loginPage.status === 200, "Synthetic login form not available");
  trackCookies(loginPage);
  const html = await loginPage.text();
  const loginForm = html.match(/<form\b[^>]*\bid="kc-form-login"[^>]*>/i)?.[0];
  const action = loginForm?.match(/\baction="([^"]+)"/i)?.[1];
  assert(action, "Keycloak login action missing");
  const loginUrl = new URL(action.replaceAll("&amp;", "&"), origin);
  assert(
    loginUrl.pathname ===
      "/realms/" + product + "-local/login-actions/authenticate",
    "Unexpected login action",
  );
  const login = await form(
    loginUrl,
    { username: "synthetic-user", password },
    { Cookie: cookie() },
  );
  assert(
    login.status === 302 || login.status === 303,
    "Synthetic login failed",
  );
  trackCookies(login);
  const redirect = new URL(login.headers.get("location"), origin);
  assert(
    redirect.origin + redirect.pathname === callback &&
      redirect.searchParams.get("state") === state &&
      redirect.searchParams.get("iss") === issuer,
    "Callback origin, state or issuer mismatch",
  );
  const code = redirect.searchParams.get("code");
  assert(code, "Authorization code not returned");
  return { code, verifier, cookie: cookie() };
}

async function exchange(code, verifier) {
  return form(discovery.token_endpoint, {
    grant_type: "authorization_code",
    client_id: webClient,
    client_secret: webSecret,
    redirect_uri: callback,
    code,
    code_verifier: verifier,
  });
}

async function tokensFor(scopes) {
  const { code, verifier, cookie } = await authorizationCode(scopes);
  const exchangeResponse = await exchange(code, verifier);
  assert(exchangeResponse.status === 200, "Authorization code exchange failed");
  const { access_token: accessToken, id_token: idToken } =
    await exchangeResponse.json();
  assert(
    typeof accessToken === "string" && typeof idToken === "string",
    "Missing OIDC tokens",
  );
  return { accessToken, idToken, cookie };
}

async function inspect(token, clientId = audience, clientSecret = apiSecret) {
  const response = await form(discovery.introspection_endpoint, {
    token,
    token_type_hint: "access_token",
    client_id: clientId,
    client_secret: clientSecret,
  });
  assert(response.status === 200, "Token introspection failed");
  return response.json();
}

function accepts(claims) {
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const now = Math.floor(Date.now() / 1000);
  return (
    claims.active === true &&
    claims.iss === issuer &&
    audiences.includes(audience) &&
    typeof claims.scope === "string" &&
    claims.scope.split(" ").includes(readScope) &&
    Number.isSafeInteger(claims.exp) &&
    claims.exp > now &&
    (claims.nbf === undefined ||
      (Number.isSafeInteger(claims.nbf) && claims.nbf <= now))
  );
}

test("authorization code with an incorrect PKCE verifier is rejected", async () => {
  const { code } = await authorizationCode(
    "openid identity-audience " + readScope,
  );
  const response = await exchange(code, randomBytes(32).toString("base64url"));
  assert(response.status === 400, "Invalid PKCE verifier was not rejected");
  const error = await response.json();
  assert(error.error === "invalid_grant", "Unexpected PKCE error");
});

test("correct issuer, audience and scope are accepted until OIDC logout", async () => {
  const { accessToken, idToken, cookie } = await tokensFor(
    "openid identity-audience " + readScope,
  );
  const claims = await inspect(accessToken);
  assert(accepts(claims), "Product access token was not accepted");
  const response = await form(
    discovery.end_session_endpoint,
    { id_token_hint: idToken, post_logout_redirect_uri: signedOut },
    { Cookie: cookie },
  );
  assert(
    response.status === 302 || response.status === 303,
    "OIDC logout failed",
  );
  assert(
    new URL(response.headers.get("location"), origin).href === signedOut,
    "Unexpected logout redirect",
  );
  assert(
    claims.exp > Math.floor(Date.now() / 1000),
    "Token expired before the revocation check",
  );
  assert(
    (await inspect(accessToken)).active === false,
    "Pre-logout token is still active",
  );
});

test("an active token for the web audience is rejected by the API client", async () => {
  const { accessToken } = await tokensFor("openid web-audience " + readScope);
  const originalClientView = await inspect(accessToken, webClient, webSecret);
  assert(
    originalClientView.active === true,
    "Wrong-audience fixture is not active",
  );
  const audiences = Array.isArray(originalClientView.aud)
    ? originalClientView.aud
    : [originalClientView.aud];
  assert(
    audiences.includes(webClient) && !audiences.includes(audience),
    "Wrong-audience fixture does not target the web client exclusively",
  );
  assert(
    (await inspect(accessToken)).active === false,
    "Wrong audience was accepted",
  );
});

test("an active token with the product audience but without read scope is rejected", async () => {
  const { accessToken } = await tokensFor("openid identity-audience");
  const claims = await inspect(accessToken);
  assert(claims.active === true, "Missing-scope fixture is not active");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  assert(
    audiences.includes(audience),
    "Missing-scope fixture has no product audience",
  );
  assert(!accepts(claims), "Missing scope was accepted");
});
