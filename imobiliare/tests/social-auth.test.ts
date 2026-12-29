import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { jwtVerify } from "jose";
import type { Configuration } from "openid-client";
import { parseAuthConfig, type AuthConfig } from "../src/lib/auth-config";
import { parseSocialConfig, socialConfig, type SocialConfig } from "../src/lib/social-config";
import { SOCIAL_COOKIE, socialStartSchema } from "../src/lib/social-auth";
import { currentSession, tokenHash } from "../src/lib/auth";
import { Database, createDriver } from "../src/lib/database";
import { initializeDatabase, hashPassword } from "../src/lib/db";
import { SqlRecords, identity, type Records } from "../src/lib/records";
import { CosmosRecords } from "../src/lib/cosmos-records";
import { TestCosmosContainer } from "./cosmos-container";
import { GET as handle } from "../src/app/api/[...path]/route";
import startupConfig from "../next.config";

const mocks = vi.hoisted(() => ({
  jar: new Map<string, string>(), cookieOptions: new Map<string, { sameSite?: string; secure?: boolean }>(),
  mail: [] as { to: string; text: string; subject: string }[],
  transport: [] as { requireTLS: boolean; secure: boolean; tls: { rejectUnauthorized: boolean; minVersion: string } }[],
  mailFails: false, mailRejected: false,
}));
vi.mock("next/headers", () => ({ cookies: async () => ({
  get: (key: string) => mocks.jar.has(key) ? { value: mocks.jar.get(key) } : undefined,
  set: (key: string, value: string, options?: { maxAge?: number; sameSite?: string; secure?: boolean }) => {
    mocks.cookieOptions.set(key, options || {});
    if (options?.maxAge === 0) mocks.jar.delete(key); else mocks.jar.set(key, value);
  },
  delete: (key: string) => mocks.jar.delete(key),
}) }));
vi.mock("nodemailer", () => ({ default: { createTransport: (options: typeof mocks.transport[number]) => {
  mocks.transport.push(options);
  return {
    sendMail: async (message: typeof mocks.mail[number]) => {
      if (mocks.mailFails) throw new Error("Synthetic SMTP outage");
      mocks.mail.push(message);
      return { accepted: mocks.mailRejected ? [] : [message.to], rejected: mocks.mailRejected ? [message.to] : [] };
    }, close: vi.fn(),
  };
} } }));
const globals = globalThis as typeof globalThis & {
  homeAtlasAuthConfig?: AuthConfig; homeAtlasSocialConfig?: SocialConfig;
  homeAtlasSocialClients?: Map<string, Configuration>; homeAtlasRecords?: Promise<Records>; homeAtlasDb?: Database;
};
const origin = "https://homeatlas.example.test";
const appleKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const signingKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...signingKey.publicKey.export({ format: "jwk" }), kid: "social-test", alg: "RS256", use: "sig" };
const env = {
  HOMEATLAS_SOCIAL_PROVIDERS: "google,apple,facebook", HOMEATLAS_APP_URL: origin,
  HOMEATLAS_GOOGLE_CLIENT_ID: "synthetic-google", HOMEATLAS_GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
  HOMEATLAS_APPLE_CLIENT_ID: "synthetic.apple.service", HOMEATLAS_APPLE_TEAM_ID: "ABCDEFGHIJ", HOMEATLAS_APPLE_KEY_ID: "0123456789",
  HOMEATLAS_APPLE_PRIVATE_KEY: appleKey.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  HOMEATLAS_FACEBOOK_CLIENT_ID: "12345678", HOMEATLAS_FACEBOOK_CLIENT_SECRET: "synthetic-facebook-secret",
  HOMEATLAS_FACEBOOK_API_VERSION: "v27.0",
  HOMEATLAS_SMTP_HOST: "smtp.example.test", HOMEATLAS_SMTP_PORT: "587",
  HOMEATLAS_SMTP_USER: "synthetic-sender", HOMEATLAS_SMTP_PASSWORD: "synthetic-mail-secret",
  HOMEATLAS_SMTP_FROM: "verify@example.test",
};
let directory: string, store: Records, database: Database | undefined, container: TestCosmosContainer | undefined;
let authorize: URL, override: Record<string, unknown>, debugOverride: Record<string, unknown>, profileOverride: Record<string, unknown>;
let tokenCalls: number, wrongSignature: boolean;
function jwt(payload: Record<string, unknown>) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const content = `${encode({ alg: "RS256", kid: "social-test" })}.${encode(payload)}`;
  const signature = sign("RSA-SHA256", Buffer.from(content), signingKey.privateKey);
  if (wrongSignature) signature[0] ^= 1;
  return `${content}.${signature.toString("base64url")}`;
}
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.pathname.endsWith("/certs") || url.pathname.endsWith("/keys")) return Response.json({ keys: [jwk] });
  if (url.hostname === "graph.facebook.com") {
    if (url.pathname.endsWith("/oauth/access_token")) {
      tokenCalls++;
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("client_secret")).toBe(env.HOMEATLAS_FACEBOOK_CLIENT_SECRET);
      expect(body.get("redirect_uri")).toBe(`${origin}/api/auth/social/facebook/callback`);
      return Response.json({ access_token: "synthetic-facebook-token" });
    }
    if (url.pathname.endsWith("/debug_token")) {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${env.HOMEATLAS_FACEBOOK_CLIENT_ID}|${env.HOMEATLAS_FACEBOOK_CLIENT_SECRET}`);
      return Response.json({ data: { app_id: env.HOMEATLAS_FACEBOOK_CLIENT_ID, user_id: "facebook-subject",
        is_valid: true, expires_at: Date.now() / 1000 + 300, ...debugOverride } });
    }
    if (url.pathname.endsWith("/me")) {
      expect(url.searchParams.get("appsecret_proof")).toMatch(/^[0-9a-f]{64}$/);
      return Response.json({ id: "facebook-subject", name: "Facebook member", email: "facebook@example.test", ...profileOverride });
    }
  }
  if (url.pathname.endsWith("/token")) {
    tokenCalls++;
    const body = new URLSearchParams(String(init?.body));
    const apple = url.hostname === "appleid.apple.com";
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("redirect_uri")).toBe(`${origin}/api/auth/social/${apple ? "apple" : "google"}/callback`);
    const row = await store.get("auth_requests", { id: tokenHash(authorize.searchParams.get("state")!) });
    expect(row).toBeUndefined();
    if (apple) {
      expect(body.has("code_verifier")).toBe(false);
      const secret = await jwtVerify(body.get("client_secret")!, appleKey.publicKey,
        { issuer: env.HOMEATLAS_APPLE_TEAM_ID, audience: "https://appleid.apple.com", algorithms: ["ES256"] });
      expect(secret.payload.sub).toBe(env.HOMEATLAS_APPLE_CLIENT_ID);
      expect(secret.protectedHeader.kid).toBe(env.HOMEATLAS_APPLE_KEY_ID);
    } else {
      expect(body.get("client_secret")).toBe(env.HOMEATLAS_GOOGLE_CLIENT_SECRET);
      expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url")).toBe(authorize.searchParams.get("code_challenge"));
    }
    return Response.json({
      access_token: "synthetic-access-token", token_type: "Bearer", expires_in: 300,
      id_token: jwt({
        iss: apple ? "https://appleid.apple.com" : "https://accounts.google.com",
        aud: apple ? env.HOMEATLAS_APPLE_CLIENT_ID : env.HOMEATLAS_GOOGLE_CLIENT_ID,
        sub: apple ? "apple-subject" : "google-subject", iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300, nonce: authorize.searchParams.get("nonce"),
        email: apple ? "apple@example.test" : "google@example.test", email_verified: apple ? "true" : true,
        name: "Social member", roles: ["admin"], ...override,
      }),
    });
  }
  throw new Error(`Unexpected synthetic-provider endpoint: ${url.pathname}`);
};
async function api(method: string, path: string, payload?: unknown, headers: Record<string, string> = {}, form = false) {
  const url = new URL(`/api/${path}`, origin);
  return handle(new NextRequest(url, {
    method, headers: { host: "homeatlas.example.test", origin, ...headers,
      ...(payload === undefined ? {} : { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" }) },
    ...(payload === undefined ? {} : { body: form ? String(payload) : JSON.stringify(payload) }),
  }), { params: Promise.resolve({ path: url.pathname.slice(5).split("/") }) });
}
async function start(provider = "google", changes: Record<string, unknown> = {}) {
  const response = await api("POST", "auth/social/start", { provider, intent: "signup", returnTo: "/profile", ...changes });
  expect(response.status, await response.clone().text()).toBe(200);
  authorize = new URL((await response.json()).url);
  return authorize.searchParams.get("state")!;
}
async function finish(provider = "google", state = authorize.searchParams.get("state")!) {
  if (provider === "apple") {
    const result = await api("POST", "auth/social/apple/callback",
      new URLSearchParams({ state, code: "synthetic-apple-code" }), { origin: "https://appleid.apple.com" }, true);
    expect(result.headers.get("location")).toBe(`${origin}/api/auth/social/apple/callback?state=${state}`);
    return api("GET", `auth/social/apple/callback?state=${state}`);
  }
  return api("GET", `auth/social/${provider}/callback?state=${state}&code=synthetic-code`);
}
function latestCode() { return mocks.mail.at(-1)!.text.match(/\b\d{6}\b/)![0]; }
async function send(email: string) { return api("POST", "auth/social/send-code", { email }); }
async function verify(code = latestCode()) { return api("POST", "auth/social/verify-code", { code }); }
beforeEach(() => {
  mkdirSync("data", { recursive: true });
  directory = mkdtempSync(join(process.cwd(), "data", "social-test-"));
  mocks.jar.clear(); mocks.cookieOptions.clear(); mocks.mail = []; mocks.transport = [];
  mocks.mailFails = false; mocks.mailRejected = false;
  delete globals.homeAtlasSocialConfig; delete globals.homeAtlasSocialClients; delete globals.homeAtlasAuthConfig;
  override = {}; debugOverride = {}; profileOverride = {}; tokenCalls = 0; wrongSignature = false;
  vi.stubGlobal("fetch", fakeFetch);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
  await database?.close(); database = undefined; container = undefined;
  delete globals.homeAtlasRecords; delete globals.homeAtlasDb; delete globals.homeAtlasAuthConfig;
  delete globals.homeAtlasSocialConfig; delete globals.homeAtlasSocialClients;
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});
describe("social startup configuration", () => {
  it("is disabled by default and validates only selected providers once at startup", () => {
    expect(parseSocialConfig({})).toEqual({ enabled: false });
    for (const bad of [
      { ...env, HOMEATLAS_SOCIAL_PROVIDERS: "google,google" }, { ...env, HOMEATLAS_SOCIAL_PROVIDERS: "unknown" },
      { ...env, HOMEATLAS_APP_URL: "http://public.example" }, { ...env, HOMEATLAS_APP_URL: "https://public.example/path" },
      { ...env, HOMEATLAS_APP_URL: "http://localhost" }, { ...env, HOMEATLAS_GOOGLE_CLIENT_SECRET: "" },
      { ...env, HOMEATLAS_APPLE_PRIVATE_KEY: "not-a-key" }, { ...env, HOMEATLAS_FACEBOOK_API_VERSION: "latest" },
      { ...env, HOMEATLAS_SMTP_PASSWORD: "" }, { ...env, HOMEATLAS_SMTP_PORT: "25" }, { ...env, HOMEATLAS_SMTP_FROM: "invalid" },
    ]) expect(() => parseSocialConfig(bad)).toThrow();
    expect(parseSocialConfig({ ...env, HOMEATLAS_SOCIAL_PROVIDERS: "google", HOMEATLAS_APP_URL: "http://localhost" })).toMatchObject({ enabled: true });
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const selected = socialConfig();
    vi.stubEnv("HOMEATLAS_SOCIAL_PROVIDERS", "");
    expect(socialConfig()).toBe(selected);
    delete globals.homeAtlasSocialConfig;
    vi.stubEnv("HOMEATLAS_AUTH_PROVIDER", "local");
    vi.stubEnv("HOMEATLAS_SOCIAL_PROVIDERS", "unknown");
    expect(() => startupConfig("phase-production-build")).not.toThrow();
    expect(() => startupConfig("phase-production-server")).toThrow();
    for (const returnTo of ["//evil.example", "/api/me", "/auth-verify", "/\\evil.example"]) {
      expect(socialStartSchema.safeParse({ provider: "google", intent: "login", returnTo }).success).toBe(false);
    }
  });
});
describe.each(["sqlite", "cosmos"] as const)("%s direct social authentication", backend => {
  beforeEach(() => {
    if (backend === "sqlite") {
      database = new Database(createDriver({ provider: "sqlite", filename: join(directory, "auth.sqlite") }),
        (connection, dialect) => initializeDatabase(connection, dialect, false));
      globals.homeAtlasDb = database; store = new SqlRecords(database);
    } else { container = new TestCosmosContainer(); store = new CosmosRecords(container); }
    globals.homeAtlasRecords = Promise.resolve(store);
    globals.homeAtlasAuthConfig = parseAuthConfig({});
    globals.homeAtlasSocialConfig = parseSocialConfig(env);
  });
  it("keeps existing config/me contracts and enables social options alongside local auth", async () => {
    expect(await (await api("GET", "auth/config")).json()).toEqual({ provider: "local" });
    expect(await (await api("GET", "me")).json()).toEqual({ user: null, favorites: [], searches: [], impersonator: null });
    expect(await (await api("GET", "auth/social/config")).json()).toEqual({ providers: ["google", "apple", "facebook"] });
    globals.homeAtlasSocialConfig = { enabled: false };
    expect(await (await api("GET", "auth/social/config")).json()).toEqual({ providers: [] });
    expect((await api("POST", "auth/social/start", { provider: "google", intent: "login" })).status).toBe(404);
  });
  it.each(["google", "apple"])("validates signed %s tokens, creates one verified UUID user, and consumes the request once", async provider => {
    const state = await start(provider, { favoriteId: "ha-01", returnTo: "/homes/ha-01" });
    if (provider === "apple") {
      expect(authorize.searchParams.get("response_mode")).toBe("form_post");
      expect(authorize.searchParams.get("scope")).toBe("email");
      expect(mocks.cookieOptions.get(SOCIAL_COOKIE)).toMatchObject({ sameSite: "none", secure: true });
    } else expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    if (container) {
      const row = (await store.all("auth_requests"))[0];
      expect(container.documents.get(identity("auth_requests", { id: row.id }))?.ttl).toBeGreaterThan(0);
    }
    expect((await finish(provider)).headers.get("location")).toBe(`${origin}/homes/ha-01`);
    const user = (await store.all("users"))[0];
    expect(user).toMatchObject({ email_verified: 1, password: "", role: "user", external_subject: `${provider}-subject` });
    expect(user.id).toMatch(/^[a-f0-9-]{36}$/);
    expect((await currentSession())?.user.id).toBe(user.id);
    expect(await (await api("GET", "auth/social/session")).json()).toEqual({ provider });
    expect(await store.get("favorites", { user_id: user.id, listing_id: "ha-01" })).toBeDefined();
    expect((await api("GET", `auth/social/${provider}/callback?state=${state}&code=replay`)).headers.get("location")).toContain("reason=invalid");
    expect(tokenCalls).toBe(1);
    await store.update("users", { id: user.id }, { role: "broker" });
    await start(provider, { intent: "login" }); await finish(provider);
    expect(await store.all("users")).toHaveLength(1);
    expect((await currentSession())?.user.role).toBe("broker");
    globals.homeAtlasSocialConfig = { enabled: false };
    expect(await currentSession()).toBeNull();
  });
  it.each([
    ["signature", {}, true], ["issuer", { iss: "https://foreign.example" }, false],
    ["audience", { aud: "wrong-app" }, false], ["nonce", { nonce: "foreign-nonce" }, false],
    ["expiry", { exp: Math.floor(Date.now() / 1000) - 600 }, false],
  ])("rejects a Google %s mismatch without provisioning", async (_name, changes, corrupt) => {
    await start(); override = changes; wrongSignature = corrupt;
    expect((await finish()).headers.get("location")).toContain("reason=invalid");
    expect(await store.all("users")).toHaveLength(0);
    expect(await store.all("sessions")).toHaveLength(0);
    expect(await store.all("auth_requests")).toHaveLength(0);
  });
  it("binds state to the browser and original app session, rejects expiry and foreign mutation origins", async () => {
    await start();
    expect((await finish("google", "foreign")).headers.get("location")).toContain("reason=invalid");
    expect(tokenCalls).toBe(0);
    const expired = await start();
    await store.update("auth_requests", { id: tokenHash(expired) }, { expires: Date.now() - 1 });
    expect((await finish()).headers.get("location")).toContain("reason=expired");
    await start(); mocks.jar.set("homeatlas_session", "different");
    expect((await finish()).headers.get("location")).toContain("reason=invalid");
    expect(tokenCalls).toBe(0);
    expect((await api("POST", "auth/social/start", { provider: "google", intent: "login" }, { origin: "https://evil.example" })).status).toBe(403);
  });
  it("bridges Apple's POST once and checks the restored Lax session before token exchange", async () => {
    const state = await start("apple");
    const token = "original-lax-session";
    const row = (await store.all("auth_requests"))[0];
    await store.update("auth_requests", { id: row.id }, { payload: JSON.stringify({ ...JSON.parse(String(row.payload)), sessionToken: tokenHash(token) }) });
    const form = (s: string) => new URLSearchParams({ state: s, code: "apple-code" });
    expect((await api("POST", "auth/social/apple/callback", form("foreign"), { origin: "https://appleid.apple.com" }, true))
      .headers.get("location")).toContain("reason=invalid");
    const first = await api("POST", "auth/social/apple/callback", form(state), { origin: "https://appleid.apple.com" }, true);
    expect(first.headers.get("location")).toContain(`/callback?state=${state}`);
    expect((await api("POST", "auth/social/apple/callback", form(state), { origin: "https://appleid.apple.com" }, true))
      .headers.get("location")).toContain("reason=invalid");
    expect(tokenCalls).toBe(0);
    mocks.jar.set("homeatlas_session", token);
    expect((await api("GET", `auth/social/apple/callback?state=${state}`)).headers.get("location")).toBe(`${origin}/profile`);
    expect(tokenCalls).toBe(1);
  });
  it.each([false, undefined])("requires an app email code when Google's signed verification is %s", async verified => {
    override = { email_verified: verified }; await start();
    expect((await finish()).headers.get("location")).toBe(`${origin}/auth-verify`);
    expect(await store.all("users")).toHaveLength(0);
    expect((await verify("123456")).status).toBe(400);
    expect((await send("google@example.test")).status).toBe(200);
    expect(mocks.transport[0]).toMatchObject({ secure: false, requireTLS: true, tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" } });
    const pending = JSON.parse(String((await store.all("auth_requests"))[0].payload));
    expect(pending.codeHash).not.toContain(latestCode());
    expect((await verify()).status).toBe(200);
    expect((await currentSession())?.user.email).toBe("google@example.test");
    expect((await verify()).status).toBe(410);
  });
  it("accepts Google's documented string verification claim and handles an empty Apple School email", async () => {
    override = { email_verified: "true" }; await start(); await finish();
    expect((await currentSession())?.user.email).toBe("google@example.test");
    override = { email: "", email_verified: false }; await start("apple"); await finish("apple");
    expect(await (await api("GET", "auth/social/pending")).json()).toMatchObject({ email: null });
    expect((await send("school@example.test")).status).toBe(200);
    expect((await verify()).status).toBe(200);
    expect((await currentSession())?.user.email).toBe("school@example.test");
  });
  it("verifies Facebook's app and user token before sending an email code, including missing provider email", async () => {
    profileOverride = { email: undefined }; await start("facebook");
    expect((await finish("facebook")).headers.get("location")).toBe(`${origin}/auth-verify`);
    expect(await (await api("GET", "auth/social/pending")).json()).toMatchObject({ provider: "facebook", email: null, sent: false });
    expect(await store.all("users")).toHaveLength(0);
    expect((await send("  chosen@example.test ")).status).toBe(200);
    expect((await verify()).status).toBe(200);
    expect((await currentSession())?.user.email).toBe("chosen@example.test");
    expect((await store.all("users"))[0]).toMatchObject({ external_subject: "facebook-subject", email_verified: 1 });
  });
  it.each([
    ["app", { app_id: "foreign" }, {}], ["invalid", { is_valid: false }, {}],
    ["expiry", { expires_at: 1 }, {}], ["user", {}, { id: "foreign" }],
  ])("rejects Facebook %s token mismatch without creating a challenge", async (_name, debug, profile) => {
    debugOverride = debug; profileOverride = profile; await start("facebook");
    expect((await finish("facebook")).headers.get("location")).toContain("reason=invalid");
    expect(await store.all("users")).toHaveLength(0);
    expect(await store.all("auth_requests")).toHaveLength(0);
  });
  it("bounds guesses, expires pending requests, rate-limits resends, and never resets guessing on resend", async () => {
    await start("facebook"); await finish("facebook");
    expect((await send("facebook@example.test")).status).toBe(200);
    const original = latestCode();
    expect((await send("facebook@example.test")).status).toBe(429);
    const wrong = original === "000000" ? "999999" : "000000";
    for (let index = 0; index < 5; index++) expect((await verify(wrong)).status).toBe(400);
    expect((await verify(original)).status).toBe(400);
    const row = (await store.all("auth_requests"))[0];
    const pending = JSON.parse(String(row.payload));
    await store.update("auth_requests", { id: row.id }, { payload: JSON.stringify({ ...pending, sentAt: Date.now() - 61000 }) });
    expect((await send("facebook@example.test")).status).toBe(200);
    expect((await verify()).status).toBe(400);
    await store.update("auth_requests", { id: row.id }, { expires: Date.now() - 1 });
    expect((await verify()).status).toBe(410);
    expect(await store.all("users")).toHaveLength(0);
  });
  it.each(["outage", "rejection"])("reports SMTP %s without leaving a usable code or provisioning an account", async kind => {
    await start("facebook"); await finish("facebook");
    mocks.mailFails = kind === "outage"; mocks.mailRejected = kind === "rejection";
    expect((await send("facebook@example.test")).status).toBe(503);
    const pending = JSON.parse(String((await store.all("auth_requests"))[0].payload));
    expect(pending.codeHash).toBeNull();
    expect(await store.all("users")).toHaveLength(0);
  });
  it("keeps global email uniqueness, rejects provider email drift, and refuses local password login for social accounts", async () => {
    const id = randomUUID();
    await store.insert("users", { id, name: "Local", email: "google@example.test", password: hashPassword("Synthetic-password") });
    await start();
    expect((await finish()).headers.get("location")).toContain("reason=conflict");
    expect(await store.all("users")).toHaveLength(1);
    override = { email: "separate@example.test" }; await start(); await finish();
    expect((await api("POST", "auth", { action: "login", email: "separate@example.test", password: "Synthetic-password" })).status).toBe(401);
    override = { email: "changed@example.test" }; await start();
    expect((await finish()).headers.get("location")).toContain("reason=conflict");
    expect((await currentSession())?.user.email).toBe("separate@example.test");
  });
  it("requires a fresh deletion email code for the same regular-user identity, never provider sign-in alone", async () => {
    expect((await api("POST", "auth/social/start", { provider: "google", intent: "delete", confirmed: true })).status).toBe(403);
    await start(); await finish();
    const user = (await store.all("users"))[0];
    expect((await api("POST", "auth/social/start", { provider: "google", intent: "delete" })).status).toBe(400);
    override = { sub: "other-subject" };
    await start("google", { intent: "delete", confirmed: true });
    expect((await finish()).headers.get("location")).toContain("reason=delete");
    expect(await store.all("users")).toHaveLength(1);
    override = {};
    await start("google", { intent: "delete", confirmed: true }); await finish();
    expect(await (await api("GET", "auth/social/pending")).json()).toMatchObject({ deleting: true, email: user.email });
    expect(await store.all("users")).toHaveLength(1);
    expect((await send(String(user.email))).status).toBe(200);
    expect(mocks.mail.at(-1)?.subject).toContain("deletion");
    expect((await verify()).status).toBe(200);
    expect(await store.all("users")).toHaveLength(0);
    expect(await store.all("sessions")).toHaveLength(0);
  });
  it("blocks deletion during impersonation or role changes and binds pending verification to the session", async () => {
    await start(); await finish();
    const user = (await store.all("users"))[0];
    await store.update("users", { id: user.id }, { role: "broker" });
    expect((await api("POST", "auth/social/start", { provider: "google", intent: "delete", confirmed: true })).status).toBe(403);
    await store.update("users", { id: user.id }, { role: "user" });
    await start("google", { intent: "delete", confirmed: true }); await finish();
    await send(String(user.email));
    await store.update("users", { id: user.id }, { role: "broker" });
    expect((await verify()).status).toBe(403);
    expect(await store.all("users")).toHaveLength(1);
    await start("facebook"); await finish("facebook");
    mocks.jar.set("homeatlas_session", "session-substitution");
    expect((await send("facebook@example.test")).status).toBe(400);
  });
  it("permits enabled social sessions with an Entra primary and prevents social sign-in while impersonating", async () => {
    const tenant = "11111111-1111-4111-8111-111111111111";
    globals.homeAtlasAuthConfig = parseAuthConfig({
      HOMEATLAS_AUTH_PROVIDER: "entra", HOMEATLAS_APP_URL: origin,
      HOMEATLAS_ENTRA_ISSUER: `https://${tenant}.ciamlogin.com/${tenant}/v2.0`,
      HOMEATLAS_ENTRA_CLIENT_ID: "22222222-2222-4222-8222-222222222222",
      HOMEATLAS_ENTRA_CLIENT_SECRET: "synthetic-secret", HOMEATLAS_ENTRA_EMAIL_FLOW: "email-otp",
    });
    await start(); await finish();
    const user = (await store.all("users"))[0];
    expect((await currentSession())?.user.id).toBe(user.id);
    expect(await (await api("GET", "auth/config")).json()).toEqual({ provider: "entra" });
    await store.update("users", { id: user.id }, { role: "admin" });
    const target = randomUUID();
    await store.insert("users", { id: target, name: "Impersonated", email: "target@example.test", password: hashPassword("Synthetic-password") });
    const session = (await store.all("sessions"))[0];
    await store.update("sessions", { token: session.token }, { impersonated_user_id: target });
    expect((await currentSession())?.user.id).toBe(target);
    expect((await api("POST", "auth/social/start", { provider: "google", intent: "login" })).status).toBe(409);
    expect((await api("POST", "auth/social/start", { provider: "google", intent: "delete", confirmed: true })).status).toBe(409);
  });
});
