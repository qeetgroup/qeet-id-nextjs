import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_URL, type CookieJar, get, signIn, testQeetID } from "./helpers/browser.js";
import { BASE_URL, type FakeKey, type FakeQeetID, MEERA, type SigningAlg, fakeQeetID } from "./helpers/fake-qeet-id.js";
import type { QeetIDNext } from "../src/index.js";

const START = new Date("2026-12-14T09:00:00.000Z").getTime();
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const SIGNED_IN = `${APP_URL}/invoices`;
const REFUSED = `${APP_URL}/invoices?authError=invalid_state`;
const JWKS = "GET /.well-known/jwks.json";
const PQ_JWKS = "GET /.well-known/jwks-pq.json";
const DISCOVERY = "GET /.well-known/openid-configuration";

/** Whether this runtime's Web Crypto has ML-DSA (Node.js 24.7 or later). */
const ML_DSA = await crypto.subtle.generateKey({ name: "ML-DSA-65" }, false, ["sign", "verify"]).then(
  () => true,
  () => false,
);

let qeet: FakeQeetID;
let qeetId: QeetIDNext;
/** Every URL the SDK fetched, whatever its origin. */
let fetched: string[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  qeet = await fakeQeetID();
  fetched = [];
  qeetId = testQeetID(qeet, {
    fetch: (input, init) => {
      fetched.push(input instanceof Request ? input.url : String(input));
      return qeet.fetch(input, init);
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function signInAt(time: number): Promise<string> {
  vi.setSystemTime(time);
  return (await signIn(qeetId, qeet, { returnTo: "/invoices" })).location;
}

function signInToInvoices(): Promise<{ jar: CookieJar; location: string }> {
  return signIn(qeetId, qeet, { returnTo: "/invoices" });
}

/** The session the browser sees, or `null`. */
async function sessionOf(jar: CookieJar): Promise<{ user: { id: string } } | null> {
  const body = (await (await qeetId.handlers.GET(get("/auth/session", jar))).json()) as { session: { user: { id: string } } | null };
  return body.session;
}

/** Signs the next ID tokens with `key`. */
function signIdTokensWith(key: FakeKey, header?: Record<string, unknown>): void {
  qeet.signIdToken = (claims) => key.sign(claims, header);
}

async function publishedKey(alg: SigningAlg): Promise<FakeKey> {
  const key = await qeet.createKey(alg);
  qeet.publish(key);
  return key;
}

function keySetCalls(): number {
  return qeet.callsTo(JWKS).length + qeet.callsTo(PQ_JWKS).length;
}

function b64(value: string | Uint8Array): string {
  return Buffer.from(value).toString("base64url");
}

const BAD_PQ_JWKS_URIS = [
  ["isn't https", "http://api.id.qeet.test/.well-known/jwks-pq.json"],
  ["is on another origin", "https://keys.elsewhere.test/.well-known/jwks-pq.json"],
] as const;

describe("which key sets", () => {
  it("reads ES256 keys from jwks_uri and ML-DSA keys from pq_jwks_uri when discovery has it", async () => {
    const { jar, location } = await signInToInvoices();
    expect(location).toBe(SIGNED_IN);
    expect((await sessionOf(jar))?.user.id).toBe(MEERA.sub);
    expect(qeet.callsTo(JWKS)).toHaveLength(1);
    expect(qeet.callsTo(PQ_JWKS)).toHaveLength(1);
  });

  it("uses jwks_uri alone when post-quantum tokens are off, and signs in with ES256 without an error", async () => {
    qeet.postQuantum = false;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { jar, location } = await signInToInvoices();
    expect(location).toBe(SIGNED_IN);
    expect((await sessionOf(jar))?.user.id).toBe(MEERA.sub);
    expect(qeet.callsTo(JWKS)).toHaveLength(1);
    expect(qeet.callsTo(PQ_JWKS)).toHaveLength(0);
    expect(logged).not.toHaveBeenCalled();
  });

  it.each(BAD_PQ_JWKS_URIS)("fails closed when pq_jwks_uri %s, before exchanging the code, and logs why", async (_, uri) => {
    qeet.pqJwksUri = uri;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await signInAt(START)).toBe(`${APP_URL}/invoices?authError=session_unavailable`);
    expect(qeet.callsTo("POST /v1/oauth/token")).toHaveLength(0);
    expect(fetched).not.toContain(uri);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0]?.[0])).toContain("pq_jwks_uri that isn't an https URL on jwks_uri's origin");
  });

  it("never takes the key set or the key from the token", async () => {
    const outsider = await qeet.createKey("ES256");
    signIdTokensWith(outsider, { jku: "https://keys.attacker.test/jwks.json", x5u: "https://keys.attacker.test/x5", jwk: outsider.jwk });
    expect(await signInAt(START)).toBe(REFUSED);
    expect(fetched.every((url) => url.startsWith(`${BASE_URL}/`))).toBe(true);
  });

  it("keeps signing in with ES256 when post-quantum tokens are turned off after discovery", async () => {
    qeet.keySetCacheControl = "max-age=60";
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await signInAt(START)).toBe(SIGNED_IN);
    qeet.postQuantum = false;
    // Discovery still names pq_jwks_uri, which now answers 404.
    expect(await signInAt(START + 2 * MINUTE)).toBe(SIGNED_IN);
    expect(await signInAt(START + HOUR + SECOND)).toBe(SIGNED_IN);
    expect(logged).not.toHaveBeenCalled();
  });
});

describe("algorithms", () => {
  it.each(["none", "HS256"])("refuses alg %s", async (alg) => {
    const ecKey = (await (await qeet.fetch(`${BASE_URL}/.well-known/jwks.json`)).json()) as { keys: unknown[] };
    qeet.signIdToken = async (claims) => {
      const signingInput = `${b64(JSON.stringify({ alg, kid: "test-key-1", typ: "JWT" }))}.${b64(JSON.stringify(claims))}`;
      if (alg === "none") return `${signingInput}.`;
      // The published public key as the HMAC secret: the classic algorithm confusion.
      const secret = new TextEncoder().encode(JSON.stringify(ecKey.keys[0]));
      const hmac = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      return `${signingInput}.${b64(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(signingInput))))}`;
    };
    expect(await signInAt(START)).toBe(REFUSED);
  });
});

describe.runIf(ML_DSA)("ML-DSA ID tokens", () => {
  it.each(["ML-DSA-65", "ML-DSA-87"] as const)("signs in with an %s ID token", async (alg) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    signIdTokensWith(await publishedKey(alg));
    const { jar, location } = await signInToInvoices();
    expect(location).toBe(SIGNED_IN);
    expect((await sessionOf(jar))?.user.id).toBe(MEERA.sub);
    expect(logged).not.toHaveBeenCalled();
  });

  it("refuses one while post-quantum tokens are off, even with its key in jwks_uri", async () => {
    qeet.postQuantum = false;
    const key = await publishedKey("ML-DSA-65");
    qeet.override(JWKS, () => Response.json({ keys: [key.jwk] }));
    signIdTokensWith(key);
    expect(await signInAt(START)).toBe(REFUSED);
    expect(qeet.callsTo(PQ_JWKS)).toHaveLength(0);
    // Discovery was read once more in case post-quantum had just been turned on, and not again so soon.
    expect(qeet.callsTo(DISCOVERY)).toHaveLength(2);
    expect(await signInAt(START + SECOND)).toBe(REFUSED);
    expect(qeet.callsTo(DISCOVERY)).toHaveLength(2);
  });

  it("verifies one at once when post-quantum tokens are turned on after discovery was read", async () => {
    qeet.postQuantum = false;
    expect(await signInAt(START)).toBe(SIGNED_IN);
    qeet.postQuantum = true;
    signIdTokensWith(await publishedKey("ML-DSA-65"));
    expect(await signInAt(START + SECOND)).toBe(SIGNED_IN);
    expect(qeet.callsTo(DISCOVERY)).toHaveLength(2);
  });

  it("refuses a forged signature", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const key = await publishedKey("ML-DSA-65");
    qeet.signIdToken = async (claims) => {
      const [header, , signature] = (await key.sign(claims)).split(".");
      return `${header}.${b64(JSON.stringify({ ...claims, sub: "someone-else" }))}.${signature}`;
    };
    expect(await signInAt(START)).toBe(REFUSED);
    expect(logged).not.toHaveBeenCalled();
  });

  it.each([
    ["ML-DSA-87", "ML-DSA-65"],
    ["ES256", "ML-DSA-65"],
    ["ML-DSA-65", "ES256"],
  ] as const)("refuses a token that says %s from a %s key", async (claimed, actual) => {
    signIdTokensWith(await publishedKey(actual), { alg: claimed });
    expect(await signInAt(START)).toBe(REFUSED);
  });
});

describe("the key cache", () => {
  it("keeps keys for the key sets' max-age, and discovery for an hour", async () => {
    expect(await signInAt(START)).toBe(SIGNED_IN);
    expect(await signInAt(START + 59 * MINUTE)).toBe(SIGNED_IN);
    expect(keySetCalls()).toBe(2);
    expect(qeet.callsTo(DISCOVERY)).toHaveLength(1);
    expect(await signInAt(START + HOUR + SECOND)).toBe(SIGNED_IN);
    expect(keySetCalls()).toBe(4);
    expect(qeet.callsTo(DISCOVERY)).toHaveLength(2);
  });

  it("keeps keys five minutes when the key sets name no max-age", async () => {
    qeet.keySetCacheControl = null;
    expect(await signInAt(START)).toBe(SIGNED_IN);
    expect(await signInAt(START + 4 * MINUTE)).toBe(SIGNED_IN);
    expect(keySetCalls()).toBe(2);
    expect(await signInAt(START + 5 * MINUTE + SECOND)).toBe(SIGNED_IN);
    expect(keySetCalls()).toBe(4);
  });

  it.each(["max-age=0", "no-store"])("keeps keys at least 30 seconds with %s, not a fetch per token", async (cacheControl) => {
    qeet.keySetCacheControl = cacheControl;
    expect(await signInAt(START)).toBe(SIGNED_IN);
    expect(await signInAt(START + 29 * SECOND)).toBe(SIGNED_IN);
    expect(keySetCalls()).toBe(2);
    expect(await signInAt(START + 31 * SECOND)).toBe(SIGNED_IN);
    expect(keySetCalls()).toBe(4);
  });

  it("never keeps keys longer than an hour, whatever max-age says", async () => {
    qeet.keySetCacheControl = "max-age=86400";
    expect(await signInAt(START)).toBe(SIGNED_IN);
    expect(await signInAt(START + HOUR + SECOND)).toBe(SIGNED_IN);
    expect(keySetCalls()).toBe(4);
  });

  it("stops using keys held through an outage an hour after they were fetched", async () => {
    qeet.keySetCacheControl = "max-age=60";
    expect(await signInAt(START)).toBe(SIGNED_IN);
    const down = () => new Response("unavailable", { status: 503 });
    qeet.override(JWKS, down);
    qeet.override(PQ_JWKS, down);
    expect(await signInAt(START + 2 * MINUTE)).toBe(SIGNED_IN);
    expect(await signInAt(START + 59 * MINUTE)).toBe(SIGNED_IN);
    expect(await signInAt(START + HOUR + SECOND)).toBe(REFUSED);
  });

  it("reads the keys once more for an unknown kid, then refuses it, and doesn't ask again at once", async () => {
    await signInAt(START);
    signIdTokensWith(await qeet.createKey("ES256"));
    expect(await signInAt(START + MINUTE)).toBe(REFUSED);
    expect(keySetCalls()).toBe(4);
    expect(await signInAt(START + MINUTE + SECOND)).toBe(REFUSED);
    expect(keySetCalls()).toBe(4);
  });

  it("verifies with a key published early, without reading the keys again", async () => {
    const next = await publishedKey("ES256");
    await signInAt(START);
    signIdTokensWith(next);
    expect(await signInAt(START + MINUTE)).toBe(SIGNED_IN);
    expect(keySetCalls()).toBe(2);
  });

  it("verifies with a key published after the keys were read", async () => {
    await signInAt(START);
    signIdTokensWith(await publishedKey(ML_DSA ? "ML-DSA-65" : "ES256"));
    expect(await signInAt(START + MINUTE)).toBe(SIGNED_IN);
    expect(keySetCalls()).toBe(4);
  });

  it("stops accepting a retired key within an hour", async () => {
    const key = await publishedKey(ML_DSA ? "ML-DSA-65" : "ES256");
    signIdTokensWith(key);
    expect(await signInAt(START)).toBe(SIGNED_IN);
    qeet.retire(key.kid);
    expect(await signInAt(START + HOUR + SECOND)).toBe(REFUSED);
  });
});

describe("a runtime without ML-DSA", () => {
  /** Web Crypto as Node.js before 24.7 has it: no ML-DSA. */
  function withoutMlDsa(): void {
    const subtle = crypto.subtle;
    for (const method of ["generateKey", "importKey", "sign", "verify"] as const) {
      const original = subtle[method].bind(subtle) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(subtle, method).mockImplementation(((...args: unknown[]) => {
        const algorithm = method === "importKey" ? args[2] : args[0];
        const name = typeof algorithm === "string" ? algorithm : (algorithm as { name?: unknown }).name;
        if (typeof name === "string" && name.startsWith("ML-DSA")) {
          return Promise.reject(new DOMException("Unrecognized algorithm name", "NotSupportedError"));
        }
        return original(...args);
      }) as never);
    }
  }

  /** A published ML-DSA-65 key and token of the right shape, with bytes no runtime is asked to check. */
  function unverifiableKey(): FakeKey {
    const kid = "ml-dsa-65-key";
    const random = (length: number) => b64(crypto.getRandomValues(new Uint8Array(length)));
    return {
      kid,
      alg: "ML-DSA-65",
      jwk: { kty: "AKP", alg: "ML-DSA-65", pub: random(1952), kid, use: "sig" },
      sign: async (claims) =>
        `${b64(JSON.stringify({ alg: "ML-DSA-65", kid, typ: "JWT" }))}.${b64(JSON.stringify(claims))}.${random(3309)}`,
    };
  }

  it("refuses an ML-DSA ID token, says why in the server's log, and still signs in with ES256", async () => {
    withoutMlDsa();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const key = unverifiableKey();
    qeet.publish(key);
    let idToken = "";
    qeet.signIdToken = async (claims) => {
      idToken = await key.sign(claims);
      return idToken;
    };
    const refused = await signInToInvoices();
    expect(refused.location).toBe(REFUSED);
    expect(await sessionOf(refused.jar)).toBeNull();
    expect(logged).toHaveBeenCalledTimes(1);
    const message = String(logged.mock.calls[0]?.[0]);
    expect(message).toContain("ML-DSA-65");
    expect(message).toContain("Node.js 24.7 or later");
    expect(message).not.toContain(idToken.split(".")[1]);

    qeet.signIdToken = qeet.sign;
    const { jar, location } = await signInToInvoices();
    expect(location).toBe(SIGNED_IN);
    expect((await sessionOf(jar))?.user.id).toBe(MEERA.sub);
    expect(logged).toHaveBeenCalledTimes(1);
  });
});
