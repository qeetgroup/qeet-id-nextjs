/**
 * Reading the session in Server Components, Server Actions and Route
 * Handlers, through `next/headers`.
 */
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { QeetIDError } from "@qeet-id/node";
import { AUTH_ERROR_PARAMETER, type Session, safeReturnTo } from "@qeet-id/react/contract";
import type { Config } from "./config.js";
import { AccessTokenError } from "./errors.js";
import { type Oidc, RENEWAL_MARGIN_MS } from "./oidc.js";
import { RETURN_TO_HEADER } from "./proxy.js";
import type { RequestCookie } from "./session/cookies.js";
import { type SessionStore, type StoredSession, toSession } from "./session/store.js";

/** Configures `requireSession()`. */
export interface RequireSessionOptions {
  /**
   * The path on this site to come back to after signing in. Default: the
   * page being rendered, as the proxy recorded it, or `/` without the proxy.
   */
  returnTo?: string;
}

/** The server helpers. Internal; reached through `createQeetID()`. */
export interface ServerHelpers {
  getSession(): Promise<Session | null>;
  requireSession(options?: RequireSessionOptions): Promise<Session>;
  getAccessToken(): Promise<string>;
}

type CookieStore = Awaited<ReturnType<typeof cookies>>;

/** Builds the server helpers. */
export function createServerHelpers(config: Config, store: SessionStore, oidc: Oidc): ServerHelpers {
  // Read and decrypted once per request in a Server Component render; in a
  // Server Action or Route Handler React's cache does nothing and every call reads.
  const getSession = cache(async (): Promise<Session | null> => {
    const stored = await store.read((await cookies()).getAll());
    return stored === null ? null : toSession(stored);
  });

  async function requireSession(options: RequireSessionOptions = {}): Promise<Session> {
    const session = await getSession();
    if (session !== null) return session;
    const recorded = options.returnTo ?? (await headers()).get(RETURN_TO_HEADER) ?? "/";
    // The page a failed sign-in came back to: signing in again would loop, so say why it failed.
    const failed = new URL(recorded, config.appOrigin).searchParams.get(AUTH_ERROR_PARAMETER);
    if (failed !== null) throw new QeetIDError(`Signing in didn't succeed (${failed}).`, { code: failed });
    const signIn = new URL(config.routes.signIn, config.appOrigin);
    signIn.searchParams.set("returnTo", safeReturnTo(recorded, config.appOrigin) ?? "/");
    redirect(`${signIn.pathname}${signIn.search}`);
  }

  async function getAccessToken(): Promise<string> {
    const jar = await cookies();
    const existing: RequestCookie[] = jar.getAll();
    const stored = await store.read(existing);
    if (stored === null) throw new AccessTokenError("not_signed_in", "Nobody is signed in.");
    const now = Date.now();
    const held = oidc.heldAccessToken(stored, now);
    if (held !== undefined && (held.expiresAt - now > RENEWAL_MARGIN_MS || stored.refreshToken === null)) return held.token;
    if (stored.refreshToken === null) throw new AccessTokenError("session_ended", "The session has ended: sign in again.");
    // Renewing rotates the refresh token, so it happens only where the new one
    // can be stored: a second use of the old one would end the session.
    if (!writable(jar, store, stored, existing, now)) {
      if (held !== undefined) return held.token;
      throw new AccessTokenError(
        "cookies_read_only",
        "This server holds no access token for the session, and a Server Component can't store the refresh token a renewal rotates. Let the proxy renew sessions, or call getAccessToken() from a Server Action or Route Handler.",
      );
    }
    const renewal = await oidc.renew(stored, now, true);
    switch (renewal.status) {
      case "renewed":
        for (const write of await store.write(renewal.session, existing)) jar.set(write.name, write.value, write.attributes);
        return renewal.accessToken;
      case "current":
      case "ended":
        oidc.forget(stored);
        for (const write of await store.write(null, existing)) jar.set(write.name, write.value, write.attributes);
        throw new AccessTokenError("session_ended", "The session has ended: sign in again.");
      case "unavailable":
        if (held !== undefined) return held.token;
        throw new AccessTokenError("session_unavailable", "No access token is at hand and Qeet ID couldn't be reached to renew it.");
    }
  }

  return { getSession, requireSession, getAccessToken };
}

/**
 * Whether cookies can be written here. Next.js lets a Server Action or Route
 * Handler set cookies and throws in a Server Component; the probe writes the
 * session's first cookie again, unchanged.
 */
function writable(jar: CookieStore, store: SessionStore, stored: StoredSession, existing: readonly RequestCookie[], now: number): boolean {
  const first = existing.find((cookie) => cookie.name === store.sessionName || cookie.name === `${store.sessionName}.0`);
  if (first === undefined) return false;
  try {
    jar.set(first.name, first.value, store.sessionAttributes(stored, now));
    return true;
  } catch {
    return false;
  }
}
