/**
 * A stand-in for Qeet ID's endpoints, behind a `fetch` function: discovery,
 * the two key sets, the authorization request (as `authorize`), the token endpoint with
 * PKCE checks, RFC 8707 resources and refresh-token rotation with reuse
 * detection (as the server does), revocation, and the two management lookups.
 * No network.
 */

export const BASE_URL = "https://api.id.qeet.test";
export const ISSUER = "https://api.id.qeet.test";
export const CLIENT_ID = "app_brightleaf_web";
export const CLIENT_SECRET = "secret_for_tests_only";
export const ORGANIZATION_ID = "5f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f";
/** An API the organisation registered as an RFC 8707 resource. */
export const ORDERS_API = "https://orders.brightleaffoods.in";
/** The access token's audience without a resource. */
export const DEFAULT_AUDIENCE = "qeet-id";

export interface FakeUser {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
  organization_id?: string;
}

export const MEERA: FakeUser = {
  sub: "0b9a2c7e-5d41-4f1e-9a3b-6c2d8e7f1a90",
  email: "meera@brightleaffoods.in",
  email_verified: true,
  name: "Meera Iyer",
  picture: "https://cdn.brightleaffoods.in/people/meera.png",
  organization_id: ORGANIZATION_ID,
};

/** What Qeet ID signs tokens with: ES256 by default, ML-DSA when an application chooses it. */
export type SigningAlg = "ES256" | "ML-DSA-65" | "ML-DSA-87";

/** A signing key the fake can publish and sign with. */
export interface FakeKey {
  kid: string;
  alg: SigningAlg;
  /** The public key as Qeet ID publishes it. */
  jwk: Record<string, unknown>;
  /** Signs a JWT with this key; `header` adds to or replaces the header's members. */
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
}

export interface RecordedCall {
  method: string;
  path: string;
  form: URLSearchParams | undefined;
  headers: Headers;
}

interface IssuedCode {
  user: FakeUser;
  nonce: string | null;
  challenge: string | null;
  redirectUri: string;
  scope: string;
  resource: string | null;
}

interface IssuedRefresh {
  user: FakeUser;
  used: boolean;
  revoked: boolean;
  /** The resource the grant is bound to. */
  resource: string | null;
}

export interface FakeQeetID {
  fetch: typeof fetch;
  calls: RecordedCall[];
  /** Plays the hosted sign-in: answers an authorization URL with the callback URL Qeet ID would redirect to. */
  authorize(authorizationUrl: string, user?: FakeUser): string;
  /** Signs a JWT with the issuer's ES256 key. */
  sign(claims: Record<string, unknown>): Promise<string>;
  /** Makes a key; `publish` it for verifiers to find it. ML-DSA needs a runtime with ML-DSA in Web Crypto. */
  createKey(alg: SigningAlg, kid?: string): Promise<FakeKey>;
  /** Publishes a key: an ML-DSA key in the post-quantum key set only, as Qeet ID does. */
  publish(key: FakeKey): void;
  /** Takes a key out of both key sets. */
  retire(kid: string): void;
  /** Whether post-quantum tokens are on: discovery has `pq_jwks_uri`, and the post-quantum key set is served. */
  postQuantum: boolean;
  /** The `pq_jwks_uri` discovery names while post-quantum tokens are on. */
  pqJwksUri: string;
  /** The key sets' `Cache-Control`, or `null` for none. */
  keySetCacheControl: string | null;
  /** Signs the ID tokens the token endpoint issues: `sign` unless a test replaces it. */
  signIdToken(claims: Record<string, unknown>): Promise<string>;
  /** Signs the access tokens the token endpoint issues: `sign` unless a test replaces it. */
  signAccessToken(claims: Record<string, unknown>): Promise<string>;
  /** Replaces one route's answer; return undefined to fall through to the default. */
  override(route: string, answer: (call: RecordedCall) => Response | undefined | Promise<Response | undefined>): void;
  /** How long access tokens live, in seconds. */
  accessTokenSeconds: number;
  /** Whether the token endpoint issues refresh tokens. */
  issueRefreshTokens: boolean;
  /** The organisation's registered RFC 8707 resources; any other is `invalid_target`. */
  resources: Set<string>;
  /** Every refresh token issued, newest last. */
  refreshTokens: string[];
  callsTo(route: string): RecordedCall[];
}

export async function fakeQeetID(): Promise<FakeQeetID> {
  const issuerKey = await createKey("ES256", "test-key-1");
  const published = new Map<string, FakeKey>([[issuerKey.kid, issuerKey]]);
  const codes = new Map<string, IssuedCode>();
  const refresh = new Map<string, IssuedRefresh>();
  const overrides = new Map<string, (call: RecordedCall) => Response | undefined | Promise<Response | undefined>>();
  const calls: RecordedCall[] = [];

  function keySet(postQuantum: boolean): Response {
    const keys = [...published.values()].filter((key) => postQuantum || key.alg === "ES256").map((key) => key.jwk);
    return Response.json({ keys }, fake.keySetCacheControl === null ? {} : { headers: { "cache-control": fake.keySetCacheControl } });
  }

  async function tokens(user: FakeUser, nonce: string | null, scope: string, resource: string | null): Promise<Response> {
    const now = Math.floor(Date.now() / 1000);
    const idClaims: Record<string, unknown> = { iss: ISSUER, sub: user.sub, aud: CLIENT_ID, iat: now, exp: now + fake.accessTokenSeconds };
    if (nonce) idClaims.nonce = nonce;
    for (const key of ["email", "email_verified", "name", "picture", "organization_id"] as const) {
      if (user[key] !== undefined) idClaims[key] = user[key];
    }
    const body: Record<string, unknown> = {
      access_token: await fake.signAccessToken({
        iss: ISSUER,
        sub: user.sub,
        // The resource alone is the audience, as Qeet ID issues it.
        aud: resource ?? DEFAULT_AUDIENCE,
        exp: now + fake.accessTokenSeconds,
        client_id: CLIENT_ID,
        jti: random(),
      }),
      id_token: await fake.signIdToken(idClaims),
      token_type: "Bearer",
      expires_in: fake.accessTokenSeconds,
      scope,
    };
    if (fake.issueRefreshTokens) {
      const token = random();
      refresh.set(token, { user, used: false, revoked: false, resource });
      fake.refreshTokens.push(token);
      body.refresh_token = token;
    }
    return Response.json(body, { headers: { "cache-control": "no-store" } });
  }

  function oauthError(error: string, status = 400): Response {
    return Response.json({ error, error_description: error }, { status });
  }

  async function answer(call: RecordedCall): Promise<Response> {
    const route = `${call.method} ${call.path}`;
    const override = overrides.get(route);
    if (override) {
      const response = await override(call);
      if (response) return response;
    }
    if (route === "GET /.well-known/openid-configuration") {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${BASE_URL}/v1/oauth/authorize`,
        token_endpoint: `${BASE_URL}/v1/oauth/token`,
        jwks_uri: `${BASE_URL}/.well-known/jwks.json`,
        ...(fake.postQuantum ? { pq_jwks_uri: fake.pqJwksUri } : {}),
        end_session_endpoint: `${BASE_URL}/v1/oauth/logout`,
        revocation_endpoint: `${BASE_URL}/oauth/revoke`,
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (route === "GET /.well-known/jwks.json") return keySet(false);
    if (route === "GET /.well-known/jwks-pq.json" && fake.postQuantum) return keySet(true);
    if (route === "POST /v1/oauth/token") {
      const form = call.form ?? new URLSearchParams();
      if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== CLIENT_SECRET) return oauthError("invalid_client", 401);
      if (form.get("grant_type") === "authorization_code") {
        const issued = codes.get(form.get("code") ?? "");
        if (!issued) return oauthError("invalid_grant");
        codes.delete(form.get("code") ?? "");
        if (issued.redirectUri !== form.get("redirect_uri")) return oauthError("invalid_grant");
        if (issued.challenge !== (await s256(form.get("code_verifier") ?? ""))) return oauthError("invalid_grant");
        // The token request may repeat the code's resource, or name one when the code has none, but not another.
        const named = form.get("resource") || null;
        if (issued.resource !== null && named !== null && named !== issued.resource) return oauthError("invalid_target");
        const resource = issued.resource ?? named;
        if (resource !== null && !fake.resources.has(resource)) return oauthError("invalid_target");
        return tokens(issued.user, issued.nonce, issued.scope, resource);
      }
      if (form.get("grant_type") === "refresh_token") {
        const issued = refresh.get(form.get("refresh_token") ?? "");
        if (!issued || issued.revoked) return oauthError("invalid_grant");
        if (issued.used) {
          // Reuse: assume theft and end every refresh token of the grant, as Qeet ID does.
          for (const entry of refresh.values()) entry.revoked = true;
          return oauthError("invalid_grant");
        }
        // A refresh may name only the grant's resource, refused before the token is spent.
        const named = form.get("resource") || null;
        if (named !== null && named !== issued.resource) return oauthError("invalid_target");
        if (issued.resource !== null && !fake.resources.has(issued.resource)) return oauthError("invalid_target");
        issued.used = true;
        return tokens(issued.user, null, "openid profile email offline_access", issued.resource);
      }
      return oauthError("unsupported_grant_type");
    }
    if (route === "POST /oauth/revoke") {
      const issued = refresh.get(call.form?.get("token") ?? "");
      if (issued) issued.revoked = true;
      return new Response(null, { status: 200 });
    }
    if (route === `GET /v1/organizations/${ORGANIZATION_ID}`) {
      return Response.json({ id: ORGANIZATION_ID, slug: "brightleaf-foods", name: "Brightleaf Foods" });
    }
    if (route === `GET /v1/users/${MEERA.sub}/organizations/${ORGANIZATION_ID}/permissions`) {
      return Response.json({
        permissions: ["invoice.read", "invoice.approve", "invoice.read"],
        grants: [
          { permission: "invoice.approve", granted_by: "role", via: "direct", role_id: "r1", role_name: "Finance approver" },
          { permission: "invoice.read", granted_by: "role", via: "direct", role_id: "r1", role_name: "Finance approver" },
        ],
      });
    }
    return Response.json({ error: { code: "not_found", message: `No route ${route}` } }, { status: 404 });
  }

  const fake: FakeQeetID = {
    calls,
    accessTokenSeconds: 600,
    issueRefreshTokens: true,
    resources: new Set([ORDERS_API]),
    postQuantum: true,
    pqJwksUri: `${BASE_URL}/.well-known/jwks-pq.json`,
    keySetCacheControl: "public, max-age=3600",
    refreshTokens: [],
    async fetch(input, init) {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.origin !== BASE_URL) throw new TypeError(`fetch to an unexpected origin: ${url.origin}`);
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : undefined;
      const form =
        headers.get("content-type")?.startsWith("application/x-www-form-urlencoded") && body !== undefined
          ? new URLSearchParams(body)
          : undefined;
      const call: RecordedCall = { method: init?.method ?? "GET", path: url.pathname, form, headers };
      calls.push(call);
      return answer(call);
    },
    authorize(authorizationUrl, user = MEERA) {
      const url = new URL(authorizationUrl);
      const code = random();
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const resource = url.searchParams.get("resource") || null;
      const callback = new URL(redirectUri);
      if (resource !== null && !fake.resources.has(resource)) {
        // An unregistered resource is refused back to the application (RFC 8707 §2).
        callback.searchParams.set("error", "invalid_target");
        callback.searchParams.set("state", url.searchParams.get("state") ?? "");
        callback.searchParams.set("iss", ISSUER);
        return callback.toString();
      }
      codes.set(code, {
        user,
        nonce: url.searchParams.get("nonce"),
        challenge: url.searchParams.get("code_challenge"),
        redirectUri,
        scope: url.searchParams.get("scope") ?? "",
        resource,
      });
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", url.searchParams.get("state") ?? "");
      callback.searchParams.set("iss", ISSUER);
      return callback.toString();
    },
    sign: (claims) => issuerKey.sign(claims),
    signIdToken: (claims) => issuerKey.sign(claims),
    signAccessToken: (claims) => issuerKey.sign(claims),
    createKey,
    publish(key) {
      published.set(key.kid, key);
    },
    retire(kid) {
      published.delete(kid);
    },
    override(route, answer) {
      overrides.set(route, answer);
    },
    callsTo(route) {
      return calls.filter((call) => `${call.method} ${call.path}` === route);
    },
  };
  return fake;
}

/** A new key pair and its public JWK, as Qeet ID publishes it (RFC 7517; AKP from RFC 9964). */
async function createKey(alg: SigningAlg, kid: string = random()): Promise<FakeKey> {
  const params = alg === "ES256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: alg };
  const pair = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey & { pub?: string };
  const jwk =
    alg === "ES256"
      ? { kty: "EC", crv: "P-256", x: exported.x, y: exported.y, kid, use: "sig", alg }
      : { kty: "AKP", alg, pub: exported.pub, kid, use: "sig" };
  return {
    kid,
    alg,
    jwk,
    async sign(claims, header = {}) {
      const head = b64(JSON.stringify({ alg, kid, typ: "JWT", ...header }));
      const payload = b64(JSON.stringify(claims));
      const algorithm = alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: alg };
      const signature = await crypto.subtle.sign(algorithm, pair.privateKey, new TextEncoder().encode(`${head}.${payload}`));
      return `${head}.${payload}.${Buffer.from(signature).toString("base64url")}`;
    },
  };
}

function b64(text: string): string {
  return Buffer.from(text).toString("base64url");
}

function random(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
}

async function s256(verifier: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
}
