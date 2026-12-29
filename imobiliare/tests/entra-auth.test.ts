import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server";
import type { Configuration } from "openid-client";
import { authConfig, parseAuthConfig, type AuthConfig } from "../src/lib/auth-config";
import { CosmosRecords } from "../src/lib/cosmos-records";
import { createDriver, Database } from "../src/lib/database";
import { hashPassword, initializeDatabase } from "../src/lib/db";
import { SqlRecords, identity, type Records } from "../src/lib/records";
import { currentSession, tokenHash } from "../src/lib/auth";
import { ENTRA_COOKIE, entraStartSchema } from "../src/lib/entra";
import { GET as handle } from "../src/app/api/[...path]/route";
import { TestCosmosContainer } from "./cosmos-container";
import startupConfig from "../next.config";

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({ cookies: async () => ({
  get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined,
  set: (key: string, value: string, options?: { maxAge?: number }) => options?.maxAge === 0 ? jar.delete(key) : jar.set(key, value),
  delete: (key: string) => jar.delete(key),
}) }));
const globals = globalThis as typeof globalThis & {
  homeAtlasAuthConfig?: AuthConfig; homeAtlasEntraClient?: Promise<Configuration>;
  homeAtlasRecords?: Promise<Records>; homeAtlasDb?: Database;
};
const tenant = "11111111-1111-4111-8111-111111111111";
const clientId = "22222222-2222-4222-8222-222222222222";
const issuer = `https://${tenant}.ciamlogin.com/${tenant}/v2.0`;
const origin = "http://localhost";
const env = {
  HOMEATLAS_AUTH_PROVIDER: "entra", HOMEATLAS_ENTRA_ISSUER: issuer,
  HOMEATLAS_ENTRA_CLIENT_ID: clientId, HOMEATLAS_ENTRA_CLIENT_SECRET: "synthetic-test-secret",
  HOMEATLAS_APP_URL: origin, HOMEATLAS_ENTRA_EMAIL_FLOW: "email-password",
};
const password = "Synthetic-local-auth-password";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };
let directory: string, store: Records, database: Database | undefined, container: TestCosmosContainer | undefined;
let authorize: URL, override: Record<string, unknown>, tokenCalls: number, discoveryCalls: number, wrongSignature: boolean;
function jwt(payload: Record<string, unknown>) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const content = `${encode({ alg: "RS256", kid: "test-key" })}.${encode(payload)}`;
  const signature = sign("RSA-SHA256", Buffer.from(content), privateKey);
  if (wrongSignature) signature[0] ^= 1;
  return `${content}.${signature.toString("base64url")}`;
}
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  const json = (value: unknown) => Response.json(value);
  if (url.pathname.endsWith("/.well-known/openid-configuration")) {
    discoveryCalls++;
    return json({
      issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys`,
      response_types_supported: ["code"], subject_types_supported: ["pairwise"],
      id_token_signing_alg_values_supported: ["RS256"], token_endpoint_auth_methods_supported: ["client_secret_post"],
      code_challenge_methods_supported: ["S256"],
    });
  }
  if (url.pathname.endsWith("/keys")) return json({ keys: [jwk] });
  if (url.pathname.endsWith("/token")) {
    tokenCalls++;
    const body = new URLSearchParams(String(init?.body));
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("redirect_uri")).toBe(`${origin}/api/auth/entra/callback`);
    expect(body.get("client_id")).toBe(clientId);
    expect(body.get("client_secret")).toBe(env.HOMEATLAS_ENTRA_CLIENT_SECRET);
    const row = await store.get("auth_requests", { id: tokenHash(authorize.searchParams.get("state")!) });
    expect(row).toBeUndefined();
    expect(body.get("code_verifier")?.length).toBeGreaterThanOrEqual(43);
    expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url")).toBe(authorize.searchParams.get("code_challenge"));
    return json({
      access_token: "synthetic-access-token", token_type: "Bearer", expires_in: 300,
      id_token: jwt({
        iss: issuer, aud: clientId, sub: "synthetic-subject", iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300, nonce: authorize.searchParams.get("nonce"),
        email: "verified@example.test", name: "Verified member", roles: ["admin"], ...override,
      }),
    });
  }
  throw new Error(`Unexpected synthetic-provider request: ${url.pathname}`);
};
async function api(method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) {
  const url = new URL(`/api/${path}`, origin);
  return handle(new NextRequest(url, {
    method, headers: { host: "localhost", origin, ...headers, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }), { params: Promise.resolve({ path: url.pathname.slice("/api/".length).split("/") }) });
}
async function start(intent = "signup", payload: Record<string, unknown> = {}) {
  const response = await api("POST", "auth/entra/start", { intent, returnTo: "/profile", ...payload });
  expect(response.status).toBe(200);
  authorize = new URL((await response.json()).url);
  return authorize.searchParams.get("state")!;
}
async function finish(state: string, extra = "") {
  return api("GET", `auth/entra/callback?code=synthetic-code&state=${state}${extra}`);
}
beforeEach(() => {
  mkdirSync("data", { recursive: true });
  directory = mkdtempSync(join(process.cwd(), "data", "entra-test-"));
  delete globals.homeAtlasAuthConfig;
  delete globals.homeAtlasEntraClient;
  jar.clear(); override = {}; tokenCalls = 0; discoveryCalls = 0; wrongSignature = false;
  vi.stubGlobal("fetch", fakeFetch);
});
afterEach(async () => {
  await database?.close();
  database = undefined; container = undefined;
  delete globals.homeAtlasRecords; delete globals.homeAtlasDb;
  delete globals.homeAtlasAuthConfig; delete globals.homeAtlasEntraClient;
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe("authentication configuration", () => {
  it("validates development/production server startup without requiring deployment settings at build time", () => {
    vi.stubEnv("HOMEATLAS_AUTH_PROVIDER", "invalid-startup-test");
    expect(() => startupConfig("phase-production-build")).not.toThrow();
    for (const phase of ["phase-production-server", "phase-development-server"]) {
      expect(() => startupConfig(phase)).toThrow("HOMEATLAS_AUTH_PROVIDER must be local or entra");
    }
  });
  it("selects once, rejects incomplete or unsafe Entra settings, and blocks unsafe return URLs", () => {
    expect(parseAuthConfig({})).toEqual({ provider: "local", sessionProvider: "local" });
    for (const bad of [{ HOMEATLAS_AUTH_PROVIDER: "unknown" }, { HOMEATLAS_AUTH_PROVIDER: "entra" },
      { ...env, HOMEATLAS_ENTRA_ISSUER: "https://login.microsoftonline.com/common/v2.0" },
      { ...env, HOMEATLAS_ENTRA_EMAIL_FLOW: "" }, { ...env, HOMEATLAS_APP_URL: "http://public.example" },
      { ...env, HOMEATLAS_ENTRA_CLIENT_SECRET: "" }, { ...env, HOMEATLAS_APP_URL: "https://public.example/other" }]) {
      expect(() => parseAuthConfig(bad)).toThrow();
    }
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const selected = authConfig();
    vi.stubEnv("HOMEATLAS_AUTH_PROVIDER", "local");
    expect(authConfig()).toBe(selected);
    expect(selected.provider).toBe("entra");
    for (const returnTo of ["//evil.example", "/\\evil.example", "/api/auth", "/%2f%2fevil.example", "https://evil.example", "/profile\n"]) {
      expect(entraStartSchema.safeParse({ intent: "login", returnTo }).success).toBe(false);
    }
  });
  it("upgrades an old SQLite schema without changing local IDs, passwords or sessions", async () => {
    const path = join(directory, "legacy.sqlite"), id = randomUUID(), encoded = hashPassword(password);
    const source = new DatabaseSync(path);
    source.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT NOT NULL,email TEXT NOT NULL UNIQUE,password TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'user');
      CREATE TABLE sessions(token TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),expires BIGINT NOT NULL);`);
    source.prepare("INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)").run(id, "Legacy member", "legacy@example.test", encoded);
    source.prepare("INSERT INTO sessions VALUES(?,?,?)").run("legacy-token", id, Date.now() + 60000);
    source.close();
    database = new Database(createDriver({ provider: "sqlite", filename: path }), (connection, dialect) => initializeDatabase(connection, dialect, false));
    const records = new SqlRecords(database);
    expect(await records.get("users", { id })).toMatchObject({ password: encoded, email_verified: 0, external_issuer: null, external_subject: null });
    expect(await records.get("sessions", { token: "legacy-token" })).toMatchObject({ user_id: id, auth_provider: "local" });
  });
});

describe.each(["sqlite", "cosmos"] as const)("%s Entra account and callback flow", backend => {
  beforeEach(() => {
    if (backend === "sqlite") {
      database = new Database(createDriver({ provider: "sqlite", filename: join(directory, "auth.sqlite") }),
        (connection, dialect) => initializeDatabase(connection, dialect, false));
      globals.homeAtlasDb = database;
      store = new SqlRecords(database);
    } else {
      container = new TestCosmosContainer();
      store = new CosmosRecords(container);
    }
    globals.homeAtlasRecords = Promise.resolve(store);
    globals.homeAtlasAuthConfig = parseAuthConfig(env);
  });
  it("creates a verified UUID user only after a signed callback, preserves its role, and consumes requests once", async () => {
    const state = await start();
    expect(authorize.searchParams.get("prompt")).toBe("create");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("scope")).toBe("openid profile email");
    expect(await store.all("users")).toHaveLength(0);
    if (container) expect(container.documents.get(identity("auth_requests", { id: (await store.all("auth_requests"))[0].id }))?.ttl).toBeGreaterThan(0);
    const response = await finish(state);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${origin}/profile`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const users = await store.all("users");
    expect(users).toHaveLength(1);
    const user = users[0];
    expect(user).toMatchObject({ email: "verified@example.test", external_issuer: issuer, external_subject: "synthetic-subject", email_verified: 1, role: "user", password: "" });
    expect(user.id).toMatch(/^[a-f0-9-]{36}$/);
    expect((await currentSession())?.user.id).toBe(user.id);
    expect(await store.all("auth_requests")).toHaveLength(0);
    expect(jar.has(ENTRA_COOKIE)).toBe(false);
    expect((await api("GET", "me")).status).toBe(200);
    expect((await api("POST", "auth", { action: "login", email: user.email, password })).status).toBe(403);
    const replay = await finish(state);
    expect(replay.headers.get("location")).toContain("reason=invalid");
    expect(tokenCalls).toBe(1);
    await store.update("users", { id: user.id }, { role: "broker" });
    const repeated = await start("login");
    expect(authorize.searchParams.get("prompt")).toBe("login");
    expect((await finish(repeated)).headers.get("location")).toBe(`${origin}/profile`);
    expect(await store.all("users")).toHaveLength(1);
    expect((await currentSession())?.user.role).toBe("broker");
    expect(discoveryCalls).toBe(1);
  });
  it.each([
    ["signature", {}, true], ["issuer", { iss: "https://other.example" }, false],
    ["audience", { aud: "other-client" }, false], ["nonce", { nonce: "wrong-nonce" }, false],
    ["expiry", { exp: Math.floor(Date.now() / 1000) - 600 }, false],
    ["unverified email", { email_verified: false }, false], ["missing email", { email: undefined }, false],
  ])("rejects %s without creating an account or session", async (_name, changes, corrupt) => {
    const state = await start();
    override = changes; wrongSignature = corrupt;
    const response = await finish(state);
    expect(response.headers.get("location")).toContain("/auth-error?");
    expect(await store.all("users")).toHaveLength(0);
    expect(await store.all("sessions")).toHaveLength(0);
    expect(await store.all("auth_requests")).toHaveLength(0);
  });
  it("rejects foreign state, expired requests, cancellation and account changes during a redirect", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await start();
    expect((await finish("foreign-state")).headers.get("location")).toContain("reason=invalid");
    expect(tokenCalls).toBe(0);
    const expired = await start();
    await store.update("auth_requests", { id: tokenHash(expired) }, { expires: Date.now() - 1000 });
    expect((await finish(expired)).headers.get("location")).toContain("reason=expired");
    const cancelled = await start();
    expect((await api("GET", `auth/entra/callback?state=${cancelled}&error=access_denied`)).headers.get("location")).toContain("reason=cancelled");
    const changed = await start();
    jar.set("homeatlas_session", "different-session");
    expect((await finish(changed)).headers.get("location")).toContain("reason=invalid");
    expect(tokenCalls).toBe(0);
  });
  it("keeps local accounts separate, reserves their email, and makes disabled-provider sessions unusable", async () => {
    globals.homeAtlasAuthConfig = parseAuthConfig({});
    expect((await api("GET", "auth/entra/callback")).status).toBe(404);
    expect((await api("POST", "auth/entra/start", { intent: "login" })).status).toBe(404);
    const signup = await api("POST", "auth", { action: "signup", name: "Local member", email: "verified@example.test", password });
    expect(signup.status).toBe(200);
    const original = (await store.all("users"))[0];
    expect((await currentSession())?.user.id).toBe(original.id);
    globals.homeAtlasAuthConfig = parseAuthConfig(env);
    expect(await currentSession()).toBeNull();
    const state = await start();
    expect((await finish(state)).headers.get("location")).toContain("reason=conflict");
    expect(await store.all("users")).toHaveLength(1);
    expect(await store.get("users", { id: original.id })).toMatchObject({ password: original.password, external_issuer: null });
    override = { email: "separate@example.test" };
    expect((await finish(await start())).headers.get("location")).toBe(`${origin}/profile`);
    expect((await currentSession())?.user.email).toBe("separate@example.test");
    globals.homeAtlasAuthConfig = parseAuthConfig({});
    expect(await currentSession()).toBeNull();
    expect((await api("POST", "auth", { action: "login", email: "separate@example.test", password })).status).toBe(401);
    expect((await api("POST", "auth", { action: "signup", name: "Collision", email: "separate@example.test", password })).status).toBe(409);
    expect((await api("POST", "auth", { action: "login", email: original.email, password })).status).toBe(200);
  });
  it("enforces unique external subjects and rejects a changed email without silently relinking", async () => {
    expect((await finish(await start())).headers.get("location")).toBe(`${origin}/profile`);
    const user = (await store.all("users"))[0];
    await expect(store.insert("users", { ...user, id: randomUUID(), email: "other@example.test" })).rejects.toThrow();
    override = { email: "changed@example.test" };
    expect((await finish(await start())).headers.get("location")).toContain("reason=conflict");
    expect(await store.get("users", { id: user.id })).toMatchObject({ email: "verified@example.test" });
  });
  it("saves a pending favorite and reports post-login save failures without misreporting authentication", async () => {
    expect((await finish(await start("signup", { favoriteId: "ha-01", returnTo: "/homes/ha-01" }))).headers.get("location")).toBe(`${origin}/homes/ha-01`);
    const user = (await store.all("users"))[0];
    expect(await store.get("favorites", { user_id: user.id, listing_id: "ha-01" })).toBeDefined();
    const insert = store.insert.bind(store);
    vi.spyOn(store, "insert").mockImplementation(async (...args) => {
      if (args[0] === "favorites") throw new Error("Synthetic favorite-storage outage");
      return insert(...args);
    });
    expect((await finish(await start("login", { favoriteId: "ha-02" }))).headers.get("location")).toContain("reason=property");
    expect((await currentSession())?.user.id).toBe(user.id);
    expect(await store.get("favorites", { user_id: user.id, listing_id: "ha-02" })).toBeUndefined();
  });
  it("requires explicit deletion confirmation and fresh authentication of the same regular-user identity", async () => {
    expect((await api("POST", "auth/entra/start", { intent: "delete", confirmed: true })).status).toBe(403);
    await finish(await start());
    const user = (await store.all("users"))[0];
    expect((await api("POST", "auth/entra/start", { intent: "delete" })).status).toBe(400);
    for (const changes of [{}, { auth_time: Math.floor(Date.now() / 1000) - 600 },
      { auth_time: Math.floor(Date.now() / 1000) + 600 },
      { auth_time: Math.floor(Date.now() / 1000), sub: "someone-else" }]) {
      override = changes;
      const state = await start("delete", { confirmed: true });
      expect(authorize.searchParams.get("max_age")).toBe("0");
      expect(authorize.searchParams.get("prompt")).toBe("login");
      expect((await finish(state)).headers.get("location")).toContain("reason=delete");
      expect((await currentSession())?.user.id).toBe(user.id);
      expect(await store.all("users")).toHaveLength(1);
    }
    await store.update("users", { id: user.id }, { role: "broker" });
    expect((await api("POST", "auth/entra/start", { intent: "delete", confirmed: true })).status).toBe(403);
    await store.update("users", { id: user.id }, { role: "user" });
    override = { auth_time: Math.floor(Date.now() / 1000) };
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await fakeFetch(input, init);
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/token")) await store.update("users", { id: user.id }, { role: "broker" });
      return response;
    });
    expect((await finish(await start("delete", { confirmed: true }))).headers.get("location")).toContain("reason=delete");
    expect(await store.all("users")).toHaveLength(1);
    vi.stubGlobal("fetch", fakeFetch);
    await store.update("users", { id: user.id }, { role: "user" });
    expect((await finish(await start("delete", { confirmed: true }))).headers.get("location")).toBe(`${origin}/`);
    expect(await store.all("users")).toHaveLength(0);
    expect(await store.all("sessions")).toHaveLength(0);
    expect(await currentSession()).toBeNull();
  });
  if (backend === "sqlite") it("grants an operator-selected role with an audit and refuses local accounts", async () => {
    await finish(await start());
    const user = (await store.all("users"))[0];
    const run = (id: string) => spawnSync(process.execPath, ["--import", "tsx", join(process.cwd(), "scripts", "auth-role.ts"), "--user", id, "--role", "admin"], {
      encoding: "utf8", timeout: 30000,
      env: { ...process.env, HOMEATLAS_STORAGE_PROVIDER: "sqlite", HOMEATLAS_DB: join(directory, "auth.sqlite"),
        HOMEATLAS_ADMIN_EMAIL: "", HOMEATLAS_ADMIN_PASSWORD: "", HOMEATLAS_PARTNER_EMAIL: "", HOMEATLAS_PARTNER_PASSWORD: "" },
    });
    const promoted = run(String(user.id));
    expect(promoted.stderr, promoted.error?.message).not.toContain("Error");
    expect(promoted.status, promoted.stderr).toBe(0);
    expect(await store.get("users", { id: user.id })).toMatchObject({ role: "admin" });
    expect(await store.get("audit", { subject: user.id, action: "operator:set-role" })).toMatchObject({ actor: "operator", target: "admin" });
    const localId = randomUUID();
    await store.insert("users", { id: localId, name: "Local", email: "local@example.test", password: hashPassword(password) });
    const rejected = run(localId);
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("does not link or promote local accounts");
    expect(await store.get("users", { id: localId })).toMatchObject({ role: "user" });
    expect(await store.get("audit", { subject: localId })).toBeUndefined();
  });
});
