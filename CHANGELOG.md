# Changelog

All notable changes to Qeet ID for Next.js are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **A token for your own API: `resource` (RFC 8707).** Set `QEET_ID_RESOURCE`, or `createQeetID({ resource })`, to
  the identifier of an API registered for your organization in Qeet ID, such as `https://orders.example.com`. It
  goes on the authorization request, the code exchange and every renewal, and the access token's audience is that
  resource alone. One per app: Qeet ID binds a sign-in to one resource. An unregistered one comes back as
  `?authError=invalid_target`; after a change, a session signed in for another resource ends at its next renewal.

## [0.2.0] — 2026-12-17

Follows the Qeet ID API's rename of tenant to organization and its single token endpoint, through
`@qeet-id/node` 0.2.0. The session contract, the routes and the exports are unchanged.

### Changed

- **Breaking: the session cookie keeps the person's claims and the refresh token only.** The ID token is checked
  at sign-in and dropped. The access token is held in the server's memory, per session, and stays in the cookie
  only when there is no refresh token. The cookie is about 0.8 KB whatever signs the tokens; an ML-DSA-87 session
  was 19 KB, over Node.js's 16 KB header limit. The cookie's format is now version 2: a session from an earlier
  release is treated as signed out and cleared, so everyone signs in again once.
- **Breaking: `getAccessToken()` renews when this server process holds no access token for the session** (after a
  restart, or on another instance), as well as when the token has less than a minute left. It stores the rotated
  refresh token in the cookie, and requests renewing together in one process make one call. In a Server
  Component, which can't store the rotated refresh token, it now throws `cookies_read_only` whenever the process
  holds no token, not only once the token has expired. Call it from a Server Action or Route Handler, or let the
  proxy renew.
- **Breaking: sign-out sends no `id_token_hint`.** Qeet ID's sign-out address gets `client_id`,
  `post_logout_redirect_uri` and `state`, and Qeet ID asks the person to confirm before it ends its own session.
- **A renewal verifies the new ID token's signature**, as sign-in does, and reads discovery before it spends the
  refresh token, so an outage keeps the session. It used to read the claims without checking the signature.
  Renewals sharing a refresh token reuse one answer for 60 seconds (was 30).
- **The proxy renews in advance when its process holds no access token** for the session (after a restart, or
  on another instance), so the render's Server Components have one. Requests reaching it together make one call.
- **Several server instances:** a process that holds no access token renews, so two instances may renew the same
  session at once. Qeet ID servers with post-quantum tokens on (discovery names `pq_jwks_uri`) give a just-rotated
  refresh token a 30-second grace window: presented again within 30 seconds, before its replacement is used, it
  gets the same new tokens, so instances renewing together are safe. Outside that window, or without it, Qeet ID
  sees the refresh token used twice and ends the person's sessions in the application: run one instance, or send
  each session to one instance (sticky sessions).
- **Post-quantum ID tokens.** An application whose tokens Qeet ID signs with ML-DSA-65 or ML-DSA-87 (FIPS 204,
  RFC 9964) now signs people in. ES256 keys come from `jwks_uri`. ML-DSA keys come from `pq_jwks_uri` when the
  discovery document has it. Without it (post-quantum tokens off), only ES256 is accepted, as before. A `pq_jwks_uri`
  that isn't https on `jwks_uri`'s origin fails closed: the sign-in is `session_unavailable` and the server's log
  says why. Key URLs come from discovery, never from the token. Each key verifies only its own
  algorithm, and `none` and HMAC are refused, through `@qeet-id/node`'s `TokenVerifier`.
- **Keys are kept for at most an hour.** The verifier is rebuilt with each hourly discovery read, so keys held
  through an outage stop working an hour after they were fetched. Post-quantum tokens turned on since discovery was
  read make discovery be read again at once, at most every 30 seconds.
- **ML-DSA needs the Node.js runtime on Node.js 24.7 or later** and an `@qeet-id/node` with ML-DSA. Elsewhere, an
  ML-DSA sign-in comes back as `invalid_state` and the server's log says why. ES256 is unchanged.
- **Depends on `@qeet-id/node` and `@qeet-id/react` `^0.2.0`**: 0.1.0 of the node SDK calls routes
  and reads a claim the API no longer has.
- **The session's organization is read from the ID token's `organization_id` claim**, which
  replaced `tenant_id`. Its name comes from `organizations.get` (`GET /v1/organizations/{organizationID}`)
  and the roles and permissions from `GET /v1/users/{userID}/organizations/{organizationID}/permissions`.
  `QEET_ID_API_KEY` needs `organization.read` (it was `tenant.read`) and `role.read`.
- **The code exchange and renewals post to `/v1/oauth/token`**, the API's one token endpoint (they
  posted to `/v1/oauth/token-code`, which is gone).

### Fixed

- **A failed sign-in no longer loops.** The proxy answers a protected page that a failed sign-in came back to
  (`?authError=`) with a `401` page naming the code and a link to try again, instead of sending it to sign in
  again; `requireSession()` throws a `QeetIDError` with the code there; and a new sign-in leaves the last one's
  `authError` off the page it comes back to. Before, a wrong client secret sent the browser round until Qeet ID
  locked the app out for 15 minutes.
- **A `picture` that isn't a link stays out of the session.** Only an http(s) `picture` of at most 2,048
  characters is kept; a whole image sent as a `data:` URL is dropped, so it can't push the session cookie past
  Node.js's 16 KB header limit.

## [0.1.0] — 2026-11-05

### Added

- **`createQeetID(options?)`**: Qeet ID for the app, from `QEET_ID_*` environment variables with options
  overriding them. A missing or invalid setting throws one `ConfigurationError` listing every problem; during
  `next build` it waits for the first request.
- **The session routes**, as `@qeet-id/react`'s session contract defines them, in one Route Handler
  (`export const { GET, POST } = qeetId.handlers`) under `basePath` (default `/auth`):
  - `GET sign-in` and `sign-up`: the authorization code request with PKCE S256, `state` and `nonce`;
    `returnTo` checked with `safeReturnTo`. `organization` and `loginHint` are accepted and not sent: Qeet ID's
    authorization endpoint has no such parameters.
  - `GET callback`: the `state` against its own sign-in cookie, the issuer (RFC 9207), the code exchange, and
    the ID token's ES256 signature, issuer, audience, expiry and nonce. A failure comes back as `?authError=`.
  - `GET session`: `{ session }`, renewing the access token a minute before it expires; `{ session: null }`
    when Qeet ID refuses; `503 session_unavailable` only when the token has expired and Qeet ID can't be reached.
  - `POST sign-out`: revokes the refresh token, clears the cookie and answers Qeet ID's end-session address
    with `id_token_hint`; an optional `returnTo` rides in `state`.
  - `POST switch-organization`: the session when it is already in that organisation, otherwise
    `501 organization_switch_unavailable`, since Qeet ID can't move an application's session.
  - The CSRF header `X-Qeet-ID-Request: 1` on every POST, `Sec-Fetch-Site: cross-site` refused,
    `Cache-Control: no-store` on every answer, the contract's error envelope, `405` with `Allow`.
- **The session cookie**: AES-256-GCM through Web Crypto with HKDF-derived keys, `__Host-Http-` prefixed,
  `Secure`, `HttpOnly`, `SameSite=Lax`; split into chunks only when large; a list of secrets for rotation;
  rolling for `sessionMaxAgeSeconds` (7 days) from each renewal.
- **Renewal** only where the cookie can be written (the proxy, the session route, Server Actions and Route
  Handlers), shared by requests carrying the same refresh token, so Qeet ID's refresh-token reuse detection
  never signs people out.
- **`qeetId.proxy({ protect })`** for `proxy.ts`: renews ahead of expiry and hands the new cookie to the same
  request's render; sends signed-out visitors of protected paths to sign in and back (`401` for other methods).
- **Server helpers:** `getSession()`, `requireSession({ returnTo? })` and `getAccessToken()` with
  `AccessTokenError` (`not_signed_in`, `session_ended`, `cookies_read_only`, `session_unavailable`).
- **The session's organisation name, roles and permissions** with `QEET_ID_API_KEY`, through `@qeet-id/node`.
- **`@qeet-id/nextjs/client`**: `@qeet-id/react` re-exported, with a `QeetIDProvider` that calls
  `router.refresh()` when the session changes.
- An App Router example, type-checked with the package.

[Unreleased]: https://github.com/qeetgroup/qeet-id-nextjs/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/qeetgroup/qeet-id-nextjs/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/qeetgroup/qeet-id-nextjs/releases/tag/v0.1.0
