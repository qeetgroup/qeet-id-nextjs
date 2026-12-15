# ADR-0005: Only the claims and the refresh token in the cookie

**Status:** Accepted (owner decision, 14 December 2026). Amends ADR-0002 (what the cookie holds) and ADR-0003
(where `getAccessToken()` renews).

## Context

ADR-0002 kept the access, refresh and ID tokens in the cookie. Qeet ID can sign an application's ID, access and
logout tokens with ML-DSA-65 or ML-DSA-87, whose signatures are 3.3 KB and 4.6 KB. A session then made a `Cookie`
header of about 14 KB (ML-DSA-65) or 19 KB (ML-DSA-87), against 2.6 KB with ES256. Node.js answers `431` to
request headers over 16 KB by default, so every request after an ML-DSA-87 sign-in failed.

Qeet ID's end-session endpoint takes `id_token_hint`, `client_id`, `post_logout_redirect_uri` and `state`, and no
`logout_hint`; without `id_token_hint` it asks the person to confirm. OAuth refresh tokens rotate on every use, and
a second use of a spent one revokes every token of the application for the person, with no grace period.

## Decision

1. The cookie (format version 2) holds a random session id, the person's claims, the organisation, roles and
   permissions, the refresh token, the latest access token's expiry and the session's `expiresAt`. The ID token is
   verified at sign-in and dropped. A version 1 cookie is treated as signed out and cleared.
2. The access token is held in the process's memory, keyed by the session id, until a minute before it expires;
   at most 5,000 sessions a process, the oldest dropped first; never logged; forgotten at sign-out and when the
   session ends. Without a refresh token it stays in the cookie, as it can't be fetched again.
3. Renewal keeps ADR-0003's places and cadence. The proxy and `getAccessToken()` also renew when the process
   holds no access token, where the cookie can be written, so the proxy's render has one; `getAccessToken()` in a
   Server Component throws `cookies_read_only` instead. Renewals
   carrying the same refresh token still share one call in a process, its answer reused for 60 seconds. The
   renewed ID token is verified like the sign-in's, after discovery is read, then dropped.
4. Sign-out uses RP-initiated logout with `client_id`, `post_logout_redirect_uri` and `state`.

## Consequences

- The cookie is about 0.8 KB whatever signs the tokens.
- A process that holds no access token renews, so two instances may present the same refresh token at once. Qeet
  ID's 30-second reuse grace window (owner decision, 14 December 2026; on where post-quantum tokens are on) gives
  the second the same new tokens while the replacement is unused. Without it Qeet ID ends the person's sessions in the application, and one
  instance or sticky sessions are needed.
- In a Server Component, an access token is available when this process holds one, which the proxy sees to.
- Signing out asks the person to confirm at Qeet ID.
- Upgrading signs everyone out once.
