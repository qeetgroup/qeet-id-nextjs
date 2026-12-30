import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_URL, type CookieJar, post, signIn, testQeetID } from "./helpers/browser.js";
import { DEFAULT_AUDIENCE, MEERA, ORDERS_API, ORGANIZATION_ID, type FakeQeetID, fakeQeetID } from "./helpers/fake-qeet-id.js";
import { AccessTokenError, type QeetIDNext, QeetIDError, RETURN_TO_HEADER } from "../src/index.js";

/** What next/headers sees: the request's cookies and headers, and whether cookies may be set here. */
const request = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  headers: new Headers(),
  /** A Server Component: Next.js refuses to set cookies. */
  readOnly: false,
  sets: [] as { name: string; value: string; options: unknown }[],
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => [...request.cookies].map(([name, value]) => ({ name, value })),
    set(name: string, value: string, options?: { maxAge?: number }) {
      if (request.readOnly) throw new Error("Cookies can only be modified in a Server Action or Route Handler.");
      request.sets.push({ name, value, options });
      if (options?.maxAge === 0) request.cookies.delete(name);
      else request.cookies.set(name, value);
    },
  }),
  headers: async () => request.headers,
}));

vi.mock("next/navigation", () => ({
  redirect(url: string): never {
    throw Object.assign(new Error("NEXT_REDIRECT"), { url });
  },
}));

const START = new Date("2026-11-05T09:00:00.000Z").getTime();

let qeet: FakeQeetID;
let qeetId: QeetIDNext;

const refreshes = () => qeet.callsTo("POST /v1/oauth/token").filter((call) => call.form?.get("grant_type") === "refresh_token");
const audienceOf = (token: string): unknown => JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")).aud;

function useJar(jar: CookieJar): void {
  request.cookies = new Map([...jar.cookies].map(([name, cookie]) => [name, cookie.value]));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  request.cookies = new Map();
  request.headers = new Headers();
  request.readOnly = false;
  request.sets = [];
  qeet = await fakeQeetID();
  qeetId = testQeetID(qeet);
});

afterEach(() => {
  vi.useRealTimers();
});

async function redirectOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error && error.message === "NEXT_REDIRECT") return (error as Error & { url: string }).url;
    throw error;
  }
  throw new Error("expected a redirect");
}

describe("getSession", () => {
  it("is null when nobody is signed in", async () => {
    expect(await qeetId.getSession()).toBeNull();
  });

  it("reads the session from the cookie, without calling Qeet ID or writing", async () => {
    useJar((await signIn(qeetId, qeet)).jar);
    const calls = qeet.calls.length;
    const session = await qeetId.getSession();
    expect(session).toMatchObject({ user: { id: MEERA.sub, name: "Meera Iyer" }, organization: { id: ORGANIZATION_ID } });
    expect(qeet.calls.length).toBe(calls);
    expect(request.sets).toEqual([]);
  });

  it("still reads a session whose access token has expired: the session lives until expiresAt", async () => {
    useJar((await signIn(qeetId, qeet)).jar);
    vi.setSystemTime(START + 3_600_000);
    expect(await qeetId.getSession()).not.toBeNull();
  });
});

describe("requireSession", () => {
  it("returns the session when there is one", async () => {
    useJar((await signIn(qeetId, qeet)).jar);
    expect((await qeetId.requireSession()).user.id).toBe(MEERA.sub);
  });

  it("redirects to sign in and back to the path the proxy recorded", async () => {
    request.headers = new Headers({ [RETURN_TO_HEADER]: "/invoices?status=due" });
    expect(await redirectOf(qeetId.requireSession())).toBe("/auth/sign-in?returnTo=%2Finvoices%3Fstatus%3Ddue");
  });

  it("prefers the returnTo it is given, and falls back to /", async () => {
    expect(await redirectOf(qeetId.requireSession({ returnTo: "/reports" }))).toBe("/auth/sign-in?returnTo=%2Freports");
    expect(await redirectOf(qeetId.requireSession())).toBe("/auth/sign-in?returnTo=%2F");
  });

  it("throws the code instead of signing in again on the page a failed sign-in came back to", async () => {
    request.headers = new Headers({ [RETURN_TO_HEADER]: "/invoices?authError=access_denied" });
    const error = await qeetId.requireSession().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(QeetIDError);
    expect((error as QeetIDError).code).toBe("access_denied");
  });

  it("never returns to another site", async () => {
    request.headers = new Headers({ [RETURN_TO_HEADER]: "https://evil.example/" });
    expect(await redirectOf(qeetId.requireSession())).toBe("/auth/sign-in?returnTo=%2F");
  });
});

describe("getAccessToken", () => {
  it("throws not_signed_in without a session", async () => {
    const error = await qeetId.getAccessToken().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AccessTokenError);
    expect(error).toBeInstanceOf(QeetIDError);
    expect((error as AccessTokenError).code).toBe("not_signed_in");
  });

  it("returns the access token while it has time left", async () => {
    useJar((await signIn(qeetId, qeet)).jar);
    const token = await qeetId.getAccessToken();
    expect(token.split(".")).toHaveLength(3);
    expect(audienceOf(token)).toBe(DEFAULT_AUDIENCE);
    expect(request.sets).toEqual([]);
  });

  it("returns a token for the resource when one is set, at sign-in and after a renewal", async () => {
    qeetId = testQeetID(qeet, { resource: ORDERS_API });
    useJar((await signIn(qeetId, qeet)).jar);
    expect(audienceOf(await qeetId.getAccessToken())).toBe(ORDERS_API);
    vi.setSystemTime(START + 590_000);
    expect(audienceOf(await qeetId.getAccessToken())).toBe(ORDERS_API);
    expect(refreshes()).toHaveLength(1);
  });

  it("renews near expiry in a Server Action or Route Handler, and stores the new cookie", async () => {
    useJar((await signIn(qeetId, qeet)).jar);
    const first = await qeetId.getAccessToken();
    vi.setSystemTime(START + 590_000);
    const renewed = await qeetId.getAccessToken();
    expect(renewed).not.toBe(first);
    const written = request.sets.filter((set) => set.value.startsWith("v1."));
    expect(written.at(-1)?.options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    // The stored cookie now holds the renewed token.
    expect(await qeetId.getAccessToken()).toBe(renewed);
  });

  it("never renews in a Server Component, where the rotated refresh token couldn't be stored", async () => {
    useJar((await signIn(qeetId, qeet)).jar);
    request.readOnly = true;
    vi.setSystemTime(START + 590_000);
    // Still valid for 10 seconds: handed out as is.
    expect(await qeetId.getAccessToken()).toMatch(/\./);
    vi.setSystemTime(START + 601_000);
    const error = await qeetId.getAccessToken().catch((caught: unknown) => caught);
    expect((error as AccessTokenError).code).toBe("cookies_read_only");
    expect(refreshes()).toHaveLength(0);
  });

  it("throws session_ended and clears the cookie when Qeet ID refuses the renewal", async () => {
    useJar((await signIn(qeetId, qeet)).jar);
    qeet.override("POST /v1/oauth/token", () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    vi.setSystemTime(START + 590_000);
    const error = await qeetId.getAccessToken().catch((caught: unknown) => caught);
    expect((error as AccessTokenError).code).toBe("session_ended");
    expect(request.cookies.size).toBe(0);
  });

  it("hands out a still-valid token when Qeet ID can't be reached, and throws session_unavailable once it expires", async () => {
    useJar((await signIn(qeetId, qeet)).jar);
    qeet.override("POST /v1/oauth/token", () => new Response("down", { status: 503 }));
    vi.setSystemTime(START + 590_000);
    expect(await qeetId.getAccessToken()).toMatch(/\./);
    vi.setSystemTime(START + 601_000);
    const error = await qeetId.getAccessToken().catch((caught: unknown) => caught);
    expect((error as AccessTokenError).code).toBe("session_unavailable");
  });

  it("holds the access token in memory: it is not in the cookie, and Qeet ID isn't asked again", async () => {
    const { jar } = await signIn(qeetId, qeet);
    useJar(jar);
    const token = await qeetId.getAccessToken();
    expect(await qeetId.getAccessToken()).toBe(token);
    expect(refreshes()).toHaveLength(0);
    expect(jar.header()).not.toContain(token);
  });

  it("renews at once in a process that doesn't hold the token, stores the rotated refresh token, then holds the new token", async () => {
    useJar((await signIn(qeetId, qeet)).jar);
    const restarted = testQeetID(qeet);
    const token = await restarted.getAccessToken();
    expect(refreshes()).toHaveLength(1);
    expect(refreshes()[0]?.form?.get("refresh_token")).toBe(qeet.refreshTokens[0]);
    expect(await restarted.getAccessToken()).toBe(token);
    expect(refreshes()).toHaveLength(1);
    // The cookie now carries the rotated refresh token: the next renewal uses it, not the spent one.
    vi.setSystemTime(START + 590_000);
    await restarted.getAccessToken();
    expect(refreshes()[1]?.form?.get("refresh_token")).toBe(qeet.refreshTokens[1]);
    expect(qeet.refreshTokens).toHaveLength(3);
  });

  it("renews once for requests that need a token together", async () => {
    useJar((await signIn(qeetId, qeet)).jar);
    const restarted = testQeetID(qeet);
    const tokens = await Promise.all(Array.from({ length: 5 }, () => restarted.getAccessToken()));
    expect(new Set(tokens).size).toBe(1);
    expect(refreshes()).toHaveLength(1);
  });

  it("throws cookies_read_only in a Server Component of a process that doesn't hold the token, and never renews", async () => {
    useJar((await signIn(qeetId, qeet)).jar);
    request.readOnly = true;
    const error = await testQeetID(qeet)
      .getAccessToken()
      .catch((caught: unknown) => caught);
    expect((error as AccessTokenError).code).toBe("cookies_read_only");
    expect(refreshes()).toHaveLength(0);
  });

  it("gives a Server Component a token after a restart, once the proxy has renewed", async () => {
    const { jar } = await signIn(qeetId, qeet);
    const restarted = testQeetID(qeet);
    const response = await restarted.proxy()(new NextRequest(new URL("/invoices", APP_URL), { headers: { cookie: jar.header() } }));
    // The render reads the cookies the proxy forwarded with the request.
    const header = response.headers.get("x-middleware-request-cookie") ?? "";
    request.cookies = new Map(header.split("; ").map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
    request.readOnly = true;
    expect(await restarted.getAccessToken()).toMatch(/^eyJ/);
    expect(refreshes()).toHaveLength(1);
  });

  it("forgets the held token at sign-out: a copy of the cookie kept past it gets none", async () => {
    const { jar } = await signIn(qeetId, qeet);
    const copy = jar.copy();
    await qeetId.handlers.POST(post("/auth/sign-out", jar));
    useJar(copy);
    const error = await qeetId.getAccessToken().catch((caught: unknown) => caught);
    expect((error as AccessTokenError).code).toBe("session_ended");
  });

  it("hands out the token without a refresh token until it expires", async () => {
    qeet.issueRefreshTokens = false;
    useJar((await signIn(qeetId, qeet)).jar);
    vi.setSystemTime(START + 590_000);
    expect(await qeetId.getAccessToken()).toMatch(/\./);
    vi.setSystemTime(START + 600_000);
    expect(((await qeetId.getAccessToken().catch((caught: unknown) => caught)) as AccessTokenError).code).toBe("not_signed_in");
  });
});
