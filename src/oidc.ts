/**
 * Everything this package asks of Qeet ID, through `@qeet-id/node`: the
 * discovery document, the authorization request, the code exchange, ID token
 * verification, renewal, revocation, the sign-out address, and (with an API
 * key) the organisation's name and the person's roles and permissions.
 */
import {
  ApiError,
  type DiscoveryDocument,
  OAuthError,
  QeetID,
  type TokenResponse,
  TokenVerificationError,
  TokenVerifier,
  type AccessTokenClaims,
  discover,
} from "@qeet-id/node";
import type { SignInErrorCode } from "@qeet-id/react/contract";
import type { Config } from "./config.js";
import type { PendingSignIn, StoredSession } from "./session/store.js";
import { VERSION } from "./version.js";

/** Renew the access token when it has less than this left: 60 seconds. */
export const RENEWAL_MARGIN_MS = 60_000;
/** How long the discovery document is reused: 1 hour. */
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
/**
 * How long a renewal's answer is reused for the same refresh token: 60 s.
 * Qeet ID rotates refresh tokens and treats a second use of one as theft,
 * ending every grant of the application for that person. Requests that
 * arrive together with the same cookie share one renewal instead.
 */
const RENEWAL_REUSE_MS = 60_000;
const MAX_PENDING_RENEWALS = 1000;
/** Calls to Qeet ID made while a person waits. */
const TIMEOUT_MS = 10_000;
/** The organisation and permission lookups, which the session can do without. */
const LOOKUP_TIMEOUT_MS = 5_000;
/** The ML-DSA algorithms (RFC 9964) Qeet ID may sign ID tokens with. */
const ML_DSA_ALGORITHMS: ReadonlySet<string> = new Set(["ML-DSA-65", "ML-DSA-87"]);
/** Discovery is read again early, for a post-quantum token, at most this often. */
const REDISCOVERY_COOLDOWN_MS = 30_000;
const FOREIGN_PQ_JWKS_URI = "Qeet ID's discovery document names a pq_jwks_uri that isn't an https URL on jwks_uri's origin.";
/** The most sessions whose access token one process holds; past it the oldest go. */
const MAX_HELD_ACCESS_TOKENS = 5000;

/** A sign-in that failed at the callback, with the code the return path carries. Internal. */
export class SignInFailure extends Error {
  readonly code: SignInErrorCode;

  constructor(code: SignInErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
  }
}

/** The outcome of `renew`. */
export type Renewal =
  /** Nothing to do: the access token has time left. */
  | { status: "current"; session: StoredSession }
  /** Renewed: write the new session. `accessToken` is now held for it. */
  | { status: "renewed"; session: StoredSession; accessToken: string }
  /** The session has ended: expired, or Qeet ID refused to renew it. Delete it. */
  | { status: "ended" }
  /** Qeet ID couldn't be reached. `usable`: the access token hasn't expired yet. */
  | { status: "unavailable"; session: StoredSession; usable: boolean };

/** The start of a sign-in: where to send the browser, and what to keep until the callback. */
export interface SignInStart {
  url: string;
  pending: PendingSignIn;
}

/** An access token and when it expires (ms since the epoch). */
export interface HeldAccessToken {
  token: string;
  expiresAt: number;
}

interface OrganizationDetails {
  name: string | null;
  roles: string[];
  permissions: string[];
}

/** Qeet ID, as the session routes use it. One per configuration; safe for concurrent use. */
export class Oidc {
  readonly #config: Config;
  readonly #client: QeetID;
  #discovery: { document: Promise<DiscoveryDocument>; fetchedAt: number } | undefined;
  #verifier: { document: DiscoveryDocument; verifier: TokenVerifier } | undefined;
  #rediscoveredAt = Number.NEGATIVE_INFINITY;
  readonly #renewals = new Map<string, { result: Promise<TokenResponse>; until: number }>();
  /** Access tokens by session id, in this process only; never logged. */
  readonly #accessTokens = new Map<string, HeldAccessToken>();

  constructor(config: Config) {
    this.#config = config;
    this.#client = new QeetID({
      baseUrl: config.baseUrl,
      ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
      ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
      timeoutMs: TIMEOUT_MS,
      appInfo: { name: "qeet-id-nextjs", version: VERSION },
    });
  }

  /** The discovery document, fetched once an hour. A failed fetch is tried again by the next caller. */
  discovery(now: number = Date.now()): Promise<DiscoveryDocument> {
    if (this.#discovery === undefined || now - this.#discovery.fetchedAt > DISCOVERY_TTL_MS) {
      const document = discover({
        baseUrl: this.#config.baseUrl,
        timeoutMs: TIMEOUT_MS,
        ...(this.#config.fetch === undefined ? {} : { fetch: this.#config.fetch }),
      });
      const entry = { document, fetchedAt: now };
      this.#discovery = entry;
      document.catch(() => {
        if (this.#discovery === entry) this.#discovery = undefined;
      });
    }
    return this.#discovery.document;
  }

  /** A new authorization request: code with PKCE S256, `state` and `nonce` (OAuth 2.1, RFC 9700 §2.1.1), and the resource if set. */
  async startSignIn(returnTo: string): Promise<SignInStart> {
    const document = await this.discovery();
    const pending: PendingSignIn = { v: 1, state: randomToken(), nonce: randomToken(), codeVerifier: randomToken(), returnTo };
    const url = new URL(document.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.#config.clientId);
    url.searchParams.set("redirect_uri", this.#config.redirectUri);
    url.searchParams.set("scope", this.#config.scope);
    // RFC 8707: the code, and every token of its grant, is for this resource.
    if (this.#config.resource !== undefined) url.searchParams.set("resource", this.#config.resource);
    url.searchParams.set("state", pending.state);
    url.searchParams.set("nonce", pending.nonce);
    url.searchParams.set("code_challenge", await s256(pending.codeVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    return { url: url.toString(), pending };
  }

  /**
   * Completes a sign-in at the callback: checks the issuer (RFC 9207),
   * exchanges the code with the PKCE verifier, verifies the ID token and its
   * nonce, and builds the session. Throws a `SignInFailure`.
   */
  async completeSignIn(code: string, iss: string | null, pending: PendingSignIn): Promise<StoredSession> {
    let document: DiscoveryDocument;
    try {
      document = await this.discovery();
    } catch (error) {
      throw new SignInFailure("session_unavailable", "Qeet ID's discovery document could not be read.", { cause: error });
    }
    try {
      pqJwksUrl(document);
    } catch (error) {
      throw new SignInFailure("session_unavailable", FOREIGN_PQ_JWKS_URI, { cause: error });
    }
    // RFC 9207 §2.4: a server that says it sends `iss` must send the right one.
    if ((iss !== null || document.authorization_response_iss_parameter_supported === true) && iss !== document.issuer) {
      throw new SignInFailure("invalid_state", "The callback's issuer is not Qeet ID's.");
    }
    let tokens: TokenResponse;
    try {
      tokens = await this.#client.oauth.authorizationCodeGrant({
        client_id: this.#config.clientId,
        client_secret: this.#config.clientSecret,
        code,
        redirect_uri: this.#config.redirectUri,
        code_verifier: pending.codeVerifier,
        ...(this.#config.resource === undefined ? {} : { resource: this.#config.resource }),
      });
    } catch (error) {
      throw new SignInFailure("session_unavailable", "The authorization code could not be exchanged.", { cause: error });
    }
    if (typeof tokens.id_token !== "string") throw new SignInFailure("session_unavailable", "Qeet ID answered without an ID token.");
    let claims: AccessTokenClaims;
    try {
      claims = await this.#verifyIdToken(document, tokens.id_token);
    } catch (error) {
      await reportUnverifiableAlgorithm(tokens.id_token);
      throw new SignInFailure("invalid_state", "The ID token failed verification.", { cause: error });
    }
    if (claims.nonce !== pending.nonce) throw new SignInFailure("invalid_state", "The ID token's nonce is not this sign-in's.");
    if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== this.#config.clientId) {
      throw new SignInFailure("invalid_state", "The ID token was issued to another party (azp).");
    }
    return this.#session(tokens, claims, null, Date.now());
  }

  /**
   * Renews the access token when it has less than a minute left, or at once
   * with `force`, with the refresh token. Requests carrying the same refresh
   * token share one renewal in this process. Never throws.
   */
  async renew(session: StoredSession, now: number = Date.now(), force = false): Promise<Renewal> {
    if (session.expiresAt <= now) return { status: "ended" };
    if (!force && session.accessTokenExpiresAt - now > RENEWAL_MARGIN_MS) return { status: "current", session };
    if (session.refreshToken === null) return session.accessTokenExpiresAt > now ? { status: "current", session } : { status: "ended" };
    const unavailable: Renewal = { status: "unavailable", session, usable: session.accessTokenExpiresAt > now };
    // Discovery first, so an outage never spends the refresh token.
    let document: DiscoveryDocument;
    try {
      document = await this.discovery();
      pqJwksUrl(document);
    } catch {
      return unavailable;
    }
    let tokens: TokenResponse;
    try {
      tokens = await this.#refresh(session.refreshToken, now);
    } catch (error) {
      return refused(error) ? { status: "ended" } : unavailable;
    }
    // The renewed ID token is verified like the sign-in's, and must name the same person (OIDC Core §12.2).
    let claims: AccessTokenClaims | undefined;
    if (tokens.id_token !== undefined) {
      try {
        claims = await this.#verifyIdToken(document, tokens.id_token);
      } catch (error) {
        return error instanceof TokenVerificationError && error.code === "jwks_unavailable" ? unavailable : { status: "ended" };
      }
      if (claims.sub !== session.user.id) return { status: "ended" };
    }
    return { status: "renewed", session: await this.#session(tokens, claims, session, Date.now()), accessToken: tokens.access_token };
  }

  /** The session's access token: from the cookie without a refresh token, else from this process's memory. */
  heldAccessToken(session: StoredSession, now: number = Date.now()): HeldAccessToken | undefined {
    if (session.accessToken !== null) return { token: session.accessToken, expiresAt: session.accessTokenExpiresAt };
    const held = this.#accessTokens.get(session.id);
    if (held !== undefined && held.expiresAt <= now) this.#accessTokens.delete(session.id);
    return held !== undefined && held.expiresAt > now ? held : undefined;
  }

  /** Forgets the access token held for a session that has ended. */
  forget(session: StoredSession): void {
    this.#accessTokens.delete(session.id);
  }

  #hold(sessionId: string, held: HeldAccessToken, now: number): void {
    this.#accessTokens.delete(sessionId);
    if (this.#accessTokens.size >= MAX_HELD_ACCESS_TOKENS) {
      for (const [id, entry] of this.#accessTokens) if (entry.expiresAt <= now) this.#accessTokens.delete(id);
    }
    while (this.#accessTokens.size >= MAX_HELD_ACCESS_TOKENS) this.#accessTokens.delete(this.#accessTokens.keys().next().value as string);
    this.#accessTokens.set(sessionId, held);
  }

  /** Revokes a refresh token and its grant (RFC 7009). Best effort: a failure leaves it to expire. */
  async revoke(refreshToken: string): Promise<void> {
    try {
      await this.#client.oauth.revoke(
        refreshToken,
        { client_id: this.#config.clientId, client_secret: this.#config.clientSecret },
        { token_type_hint: "refresh_token" },
        { timeoutMs: LOOKUP_TIMEOUT_MS, maxRetries: 0 },
      );
    } catch {
      // Ending Qeet ID's session (the sign-out's redirect) ends the grant too.
    }
  }

  /**
   * Where the browser goes to sign out of Qeet ID too: its end-session
   * endpoint (RP-initiated logout) with `client_id` and the registered
   * post-logout address, `returnTo` riding in `state`. With no ID token to
   * send, Qeet ID asks the person to confirm. Without a session, `returnTo`.
   */
  async signOutUrl(signedIn: boolean, returnTo: string | undefined): Promise<string> {
    if (!signedIn) return returnTo ?? "/";
    let endpoint = `${this.#config.baseUrl}/v1/oauth/logout`;
    try {
      endpoint = (await this.discovery()).end_session_endpoint ?? endpoint;
    } catch {
      // Discovery is down; the endpoint's address is fixed anyway.
    }
    const url = new URL(endpoint);
    url.searchParams.set("client_id", this.#config.clientId);
    url.searchParams.set("post_logout_redirect_uri", this.#config.postLogoutRedirectUri);
    if (returnTo !== undefined) url.searchParams.set("state", returnTo);
    return url.toString();
  }

  /** Verifies the ID token, reading discovery again once if post-quantum was turned on since. */
  async #verifyIdToken(document: DiscoveryDocument, idToken: string): Promise<AccessTokenClaims> {
    try {
      return await this.#tokenVerifier(document).verify(idToken);
    } catch (error) {
      const offHere =
        error instanceof TokenVerificationError && error.code === "unsupported_algorithm" && pqJwksUrl(document) === undefined;
      const fresh = offHere ? await this.#rediscover() : undefined;
      if (fresh === undefined || fresh.issuer !== document.issuer || pqJwksUrl(fresh) === undefined) throw error;
      return this.#tokenVerifier(fresh).verify(idToken);
    }
  }

  /** Discovery read again at once, at most every 30 s; `undefined` when it can't be. */
  async #rediscover(now: number = Date.now()): Promise<DiscoveryDocument | undefined> {
    if (now - this.#rediscoveredAt < REDISCOVERY_COOLDOWN_MS) return undefined;
    this.#rediscoveredAt = now;
    this.#discovery = undefined;
    return this.discovery(now).catch(() => undefined);
  }

  /** One verifier per discovery document, so no key outlives an hour; key URLs never come from the token. */
  #tokenVerifier(document: DiscoveryDocument): TokenVerifier {
    if (this.#verifier?.document !== document) {
      const pq = pqJwksUrl(document);
      const verifier = new TokenVerifier({
        issuer: document.issuer,
        audience: this.#config.clientId,
        jwksUrl: document.jwks_uri,
        ...(pq === undefined ? {} : { postQuantum: true, pqJwksUrl: pq }),
        ...(this.#config.fetch === undefined ? {} : { fetch: this.#config.fetch }),
      });
      this.#verifier = { document, verifier };
    }
    return this.#verifier.verifier;
  }

  async #refresh(refreshToken: string, now: number): Promise<TokenResponse> {
    const key = await sha256(refreshToken);
    const pending = this.#renewals.get(key);
    if (pending !== undefined && pending.until > now) return pending.result;
    for (const [entry, { until }] of this.#renewals) if (until <= now) this.#renewals.delete(entry);
    while (this.#renewals.size >= MAX_PENDING_RENEWALS) this.#renewals.delete(this.#renewals.keys().next().value as string);
    const result = this.#client.oauth.refreshTokenGrant({
      client_id: this.#config.clientId,
      client_secret: this.#config.clientSecret,
      refresh_token: refreshToken,
      // A grant bound to another resource is refused (invalid_target): the session ends.
      ...(this.#config.resource === undefined ? {} : { resource: this.#config.resource }),
    });
    this.#renewals.set(key, { result, until: now + RENEWAL_REUSE_MS });
    // A refusal is shared like an answer; an outage isn't, so the next request tries again.
    result.catch((error: unknown) => {
      if (!refused(error)) this.#renewals.delete(key);
    });
    return result;
  }

  async #session(
    tokens: TokenResponse,
    claims: Record<string, unknown> | undefined,
    previous: StoredSession | null,
    now: number,
  ): Promise<StoredSession> {
    // A renewal without an ID token keeps what the session knew.
    const user = claims === undefined && previous !== null ? previous.user : userFrom(claims ?? {});
    const organizationId = claims === undefined ? (previous?.organization?.id ?? null) : stringOrNull(claims.organization_id);
    const accessTokenExpiresAt = now + Math.max(0, tokens.expires_in) * 1000;
    const refreshToken = typeof tokens.refresh_token === "string" ? tokens.refresh_token : null;
    const known = previous?.organization?.id === organizationId ? previous : null;
    const details = organizationId === null ? null : await this.#details(organizationId, user.id);
    const id = previous?.id ?? randomToken();
    // Held here while a refresh token can fetch it again; otherwise the cookie keeps it.
    if (refreshToken !== null) this.#hold(id, { token: tokens.access_token, expiresAt: accessTokenExpiresAt }, now);
    return {
      v: 2,
      id,
      user,
      organization: organizationId === null ? null : { id: organizationId, name: details?.name ?? known?.organization?.name ?? null },
      roles: details?.roles ?? known?.roles ?? [],
      permissions: details?.permissions ?? known?.permissions ?? [],
      refreshToken,
      accessToken: refreshToken === null ? tokens.access_token : null,
      accessTokenExpiresAt,
      expiresAt: refreshToken === null ? accessTokenExpiresAt : now + this.#config.sessionMaxAgeSeconds * 1000,
    };
  }

  /** The organisation's name and the person's roles and permissions, with the API key; `null` without one or when both lookups fail. */
  async #details(organizationId: string, userId: string): Promise<OrganizationDetails | null> {
    if (this.#config.apiKey === undefined) return null;
    const options = { timeoutMs: LOOKUP_TIMEOUT_MS, maxRetries: 0 };
    const [organization, access] = await Promise.allSettled([
      this.#client.organizations.get(organizationId, options),
      this.#client.permissions.listEffective(organizationId, userId, options),
    ]);
    if (organization.status === "rejected" && access.status === "rejected") return null;
    const roles = access.status === "fulfilled" ? access.value.grants.map((grant) => grant.role_name).filter(isText) : [];
    return {
      name: organization.status === "fulfilled" && isText(organization.value.name) ? organization.value.name : null,
      roles: [...new Set(roles)].sort(),
      permissions: access.status === "fulfilled" ? [...new Set(access.value.permissions.filter(isText))].sort() : [],
    };
  }
}

/** Whether Qeet ID refused (rather than failed to answer): the grant is gone. */
function refused(error: unknown): boolean {
  if (error instanceof OAuthError) return true;
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

function userFrom(claims: Record<string, unknown>): StoredSession["user"] {
  const email = stringOrNull(claims.email);
  return {
    id: typeof claims.sub === "string" ? claims.sub : "",
    email,
    emailVerified: email !== null && claims.email_verified === true,
    name: stringOrNull(claims.name),
    picture: pictureLink(claims.picture),
  };
}

/** The longest `picture` the session keeps: a link fits in the cookie, a whole image doesn't. */
const MAX_PICTURE_LENGTH = 2048;

/** `picture` when it's an http(s) link short enough to keep; a `data:` image or anything else is dropped. */
function pictureLink(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_PICTURE_LENGTH || !URL.canParse(value)) return null;
  const { protocol } = new URL(value);
  return protocol === "https:" || protocol === "http:" ? value : null;
}

/** Discovery's `pq_jwks_uri`, `undefined` with post-quantum off; fails closed unless https on `jwks_uri`'s origin. */
function pqJwksUrl(document: DiscoveryDocument): string | undefined {
  const value = document.pq_jwks_uri;
  if (typeof value !== "string" || value === "") return undefined;
  if (isHttpsOnOrigin(value, document.jwks_uri)) return value;
  console.error(`[@qeet-id/nextjs] A sign-in was refused: ${FOREIGN_PQ_JWKS_URI}`);
  throw new TokenVerificationError("jwks_unavailable", FOREIGN_PQ_JWKS_URI);
}

function isHttpsOnOrigin(url: string, sibling: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.origin === new URL(sibling).origin;
  } catch {
    return false;
  }
}

/** One base64url JSON object of a JWT, unverified, or `undefined` when it isn't one. */
function decodeSegment(segment: string | undefined): Record<string, unknown> | undefined {
  if (segment === undefined || !/^[A-Za-z0-9_-]+$/.test(segment)) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Logs why an ML-DSA ID token was refused where Web Crypto lacks ML-DSA; the header only names it. */
async function reportUnverifiableAlgorithm(idToken: string): Promise<void> {
  const alg = decodeSegment(idToken.split(".")[0])?.alg;
  if (typeof alg !== "string" || !ML_DSA_ALGORITHMS.has(alg) || (await runtimeSupports(alg))) return;
  console.error(
    `[@qeet-id/nextjs] A sign-in was refused: its ID token is signed with ${alg}, which this runtime can't verify. ` +
      "ML-DSA needs the Node.js runtime on Node.js 24.7 or later.",
  );
}

/** Whether this runtime's Web Crypto has the algorithm. */
async function runtimeSupports(alg: string): Promise<boolean> {
  try {
    await crypto.subtle.generateKey({ name: alg }, false, ["sign", "verify"]);
    return true;
  } catch {
    return false;
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** 256 random bits, base64url: 43 characters, as PKCE's verifier wants (RFC 7636 §4.1). */
function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/** The PKCE S256 challenge of a verifier (RFC 7636 §4.2). */
async function s256(verifier: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
}

async function sha256(value: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toString("hex");
}
