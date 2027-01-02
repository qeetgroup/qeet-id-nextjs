import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_URL, type CookieJar, SECRET, get, post, signIn, testQeetID } from "./helpers/browser.js";
import { type FakeQeetID, MEERA, type SigningAlg, fakeQeetID } from "./helpers/fake-qeet-id.js";
import type { QeetIDNext } from "../src/index.js";
import { Sealer } from "../src/session/crypto.js";

const SESSION_COOKIE = "__Host-Http-qeet-id-session";
/** What a browser keeps per cookie, name and attributes included (RFC 6265 §6.1). */
const BROWSER_COOKIE_LIMIT = 4096;

const ML_DSA = await crypto.subtle.generateKey({ name: "ML-DSA-65" }, false, ["sign", "verify"]).then(
  () => true,
  () => false,
);

let qeet: FakeQeetID;
let qeetId: QeetIDNext;

beforeEach(async () => {
  qeet = await fakeQeetID();
  qeetId = testQeetID(qeet);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Signs in with ID and access tokens both signed with `alg`, as Qeet ID does for an application that chose it. */
async function signInWith(alg: SigningAlg): Promise<CookieJar> {
  if (alg !== "ES256") {
    const key = await qeet.createKey(alg);
    qeet.publish(key);
    qeet.signIdToken = (claims) => key.sign(claims);
    qeet.signAccessToken = (claims) => key.sign(claims);
  }
  const { jar, location } = await signIn(qeetId, qeet);
  expect(location).toBe(`${APP_URL}/`);
  return jar;
}

async function stored(jar: CookieJar): Promise<Record<string, unknown>> {
  return (await new Sealer([SECRET]).unseal(jar.cookies.get(SESSION_COOKIE)?.value ?? "", "session")) as Record<string, unknown>;
}

describe("the session cookie", () => {
  it("keeps the person's claims and the refresh token, not the ID or access token", async () => {
    const jar = await signInWith("ES256");
    const session = await stored(jar);
    expect(Object.keys(session).sort()).toEqual(
      [
        "v",
        "id",
        "user",
        "organization",
        "roles",
        "permissions",
        "refreshToken",
        "accessToken",
        "accessTokenExpiresAt",
        "expiresAt",
      ].sort(),
    );
    expect(session).toMatchObject({
      v: 2,
      user: { id: MEERA.sub, email: MEERA.email },
      refreshToken: qeet.refreshTokens[0],
      accessToken: null,
    });
    expect(JSON.stringify(session)).not.toMatch(/eyJ/);
  });

  it("keeps the access token only without a refresh token, as it can't be fetched again", async () => {
    qeet.issueRefreshTokens = false;
    const session = await stored(await signInWith("ES256"));
    expect(session).toMatchObject({ refreshToken: null, accessToken: expect.stringMatching(/^eyJ/) });
  });

  it.each((ML_DSA ? ["ES256", "ML-DSA-65", "ML-DSA-87"] : ["ES256"]) as SigningAlg[])(
    "is one cookie well under 4 KB with %s tokens",
    async (alg) => {
      const jar = await signInWith(alg);
      expect(jar.names()).toEqual([SESSION_COOKIE]);
      const value = jar.cookies.get(SESSION_COOKIE)?.value ?? "";
      expect(`${SESSION_COOKIE}=${value}`.length).toBeLessThan(BROWSER_COOKIE_LIMIT / 2);
    },
  );

  it.runIf(ML_DSA)("is about the same size whatever signs the tokens", async () => {
    const sizes: number[] = [];
    for (const alg of ["ES256", "ML-DSA-65", "ML-DSA-87"] as const) {
      qeet = await fakeQeetID();
      qeetId = testQeetID(qeet);
      sizes.push((await signInWith(alg)).header().length);
    }
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThan(16);
  });

  it("treats an earlier cookie, with the tokens in it, as signed out and clears it", async () => {
    const now = Date.now();
    const v1 = await new Sealer([SECRET]).seal(
      {
        v: 1,
        user: { id: MEERA.sub, email: null, emailVerified: false, name: null, picture: null },
        organization: null,
        roles: [],
        permissions: [],
        accessToken: "eyJ.old.access",
        accessTokenExpiresAt: now + 600_000,
        refreshToken: "old-refresh",
        idToken: "eyJ.old.id",
        expiresAt: now + 86_400_000,
      },
      "session",
    );
    const response = await qeetId.handlers.GET(get("/auth/session", undefined, { cookie: `${SESSION_COOKIE}=${v1}` }));
    expect(await response.json()).toEqual({ session: null });
    expect(response.headers.getSetCookie().join("\n")).toMatch(new RegExp(`^${SESSION_COOKIE}=; .*Max-Age=0`, "m"));
  });
});

describe("tokens stay out of logs", () => {
  it("logs nothing with a token in it, from sign-in to renewal to sign-out", async () => {
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((arg) => (arg instanceof Error ? `${arg.message} ${String(arg.cause)}` : String(arg))).join(" "));
      });
    }
    const issued: string[] = [];
    const sign = qeet.sign;
    qeet.signIdToken = async (claims) => {
      const token = await sign(claims);
      issued.push(token);
      return token;
    };
    qeet.signAccessToken = qeet.signIdToken;
    // Tokens with under a minute left, so every session read renews.
    qeet.accessTokenSeconds = 30;
    const { jar } = await signIn(qeetId, qeet);
    jar.take(await qeetId.handlers.GET(get("/auth/session", jar)));
    const signedIn = jar.copy();
    qeet.override("POST /v1/oauth/token", () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    expect(await (await qeetId.handlers.GET(get("/auth/session", jar))).json()).toEqual({ session: null });
    await qeetId.handlers.POST(post("/auth/sign-out", signedIn, { returnTo: "/goodbye" }));
    const secrets = [...issued, ...qeet.refreshTokens];
    expect(secrets).toHaveLength(6);
    for (const line of lines) for (const secret of secrets) expect(line).not.toContain(secret);
  });
});
