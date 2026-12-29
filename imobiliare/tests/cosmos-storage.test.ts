import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server";
import * as cosmos from "../src/lib/cosmos-records";
import { TestCosmosContainer } from "./cosmos-container";
import { records, bootstrapRecords } from "../src/lib/persistence";
import { storageConfig } from "../src/lib/storage-config";
import { createDriver, Database } from "../src/lib/database";
import { hashPassword, initializeDatabase, recordAudit } from "../src/lib/db";
import { identity, type Records } from "../src/lib/records";
import { migrateSQLiteToCosmos } from "../src/lib/cosmos-migration";
import { storageTables } from "../src/lib/storage-migration";
import { assignSampleProperties, ownedListing, publicInventory, publicListing } from "../src/lib/property-store";
import { conversationDetail, listConversations, readConversation, sendMessage, startConversation } from "../src/lib/messaging";
import { readStoredImage, storeImage, uploadImage } from "../src/lib/media";
import { absoluteImagePath, imageFilePath } from "../src/lib/media-files";
import { currentSession, tokenHash } from "../src/lib/auth";
import { GET as handle } from "../src/app/api/[...path]/route";

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({ cookies: async () => ({
  get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined,
  set: (key: string, value: string) => jar.set(key, value),
  delete: (key: string) => jar.delete(key),
}) }));
const globals = globalThis as typeof globalThis & { homeAtlasRecords?: Promise<Records>; homeAtlasDb?: Database };
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=", "base64");
const password = "Synthetic-Cosmos-test-password";
const envKeys = ["HOMEATLAS_MARKET", "HOMEATLAS_STORAGE_PROVIDER", "HOMEATLAS_DB", "HOMEATLAS_MEDIA_DIR", "HOMEATLAS_COSMOS_ENDPOINT",
  "HOMEATLAS_COSMOS_KEY", "HOMEATLAS_ADMIN_EMAIL", "HOMEATLAS_ADMIN_PASSWORD", "HOMEATLAS_BROKER_EMAIL",
  "HOMEATLAS_BROKER_PASSWORD", "HOMEATLAS_PARTNER_EMAIL", "HOMEATLAS_PARTNER_PASSWORD"];
let previous: Record<string, string | undefined>, directory: string, store: cosmos.CosmosRecords, container: TestCosmosContainer;
beforeEach(() => {
  previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  mkdirSync("data", { recursive: true });
  directory = mkdtempSync(join(process.cwd(), "data", "cosmos-test-"));
  process.env.HOMEATLAS_DB = join(directory, "local.sqlite");
  process.env.HOMEATLAS_MEDIA_DIR = join(directory, "media");
  container = new TestCosmosContainer();
  store = new cosmos.CosmosRecords(container);
  globals.homeAtlasRecords = Promise.resolve(store);
  jar.clear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  delete globals.homeAtlasRecords;
  await globals.homeAtlasDb?.close();
  delete globals.homeAtlasDb;
  for (const key of envKeys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  rmSync(directory, { recursive: true, force: true });
});
async function user(id = randomUUID(), role = "user") {
  await store.insert("users", { id, name: role, email: `${id}@example.test`, password: hashPassword(password), role });
  return id;
}
const audit = (id: string) => (action: string, target: string) => recordAudit(id, id, action, target);
async function thread() {
  const owner = await user(), buyer = await user();
  await assignSampleProperties(owner, audit(owner));
  const conversation = await startConversation(buyer, "ha-01", { message: "First message", clientId: randomUUID() }, audit(buyer));
  return { owner, buyer, id: conversation.id };
}
function configureCosmos() {
  process.env.HOMEATLAS_STORAGE_PROVIDER = "cosmos";
  process.env.HOMEATLAS_COSMOS_ENDPOINT = "https://synthetic.documents.azure.com";
  process.env.HOMEATLAS_COSMOS_KEY = "synthetic-test-key";
}
async function api(method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) {
  const url = `http://localhost/api/${path}`;
  return handle(new NextRequest(url, {
    method, headers: { host: "localhost", origin: "http://localhost", ...(payload === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }), { params: Promise.resolve({ path: new URL(url).pathname.slice("/api/".length).split("/") }) });
}

describe("Cosmos backend selection and native invariants", () => {
  it("assigns and edits Romanian land as native documents without changing its market", async () => {
    process.env.HOMEATLAS_MARKET = "ro";
    const owner = await user();
    expect(await assignSampleProperties(owner, audit(owner))).toEqual({ assigned: 18, total: 18 });
    const land = await ownedListing("ha-103", owner);
    expect(land).toMatchObject({ type: "Land", market: "ro", schemaVersion: 2, details: { areaSqm: 650 } });
    expect((await publicInventory()).every(l => l.market === "ro")).toBe(true);
    expect((await api("POST", "auth", { action: "login", email: `${owner}@example.test`, password })).status).toBe(200);
    const savedSearch = await api("POST", "saved-searches", { name: "Romanian land", query: "mode=buy&type=Land" });
    expect(savedSearch.status).toBe(201);
    expect(new URLSearchParams((await savedSearch.json()).search.query).get("q")).toBe("");
    const original = JSON.parse(String((await store.get("property_listings", { id: "ha-103" }))?.payload));
    const updated = { ...original, details: { ...original.details, areaSqm: 800.25 } };
    expect((await api("PUT", "my-listings/ha-103", { listing: updated, confirmed: true })).status).toBe(200);
    expect(await publicListing("ha-103")).toMatchObject({ details: { areaSqm: 800.25 } });
    expect((await api("PUT", "my-listings/ha-103", { listing: { ...updated, market: "us", zip: "78704" }, confirmed: true })).status).toBe(400);
    expect((await ownedListing("ha-103", owner))?.market).toBe("ro");
    process.env.HOMEATLAS_MARKET = "us";
    expect((await publicInventory()).some(l => l.id === "ha-103")).toBe(false);
    expect(await ownedListing("ha-103", owner)).toMatchObject({ details: { areaSqm: 800.25 } });
  });
  it("selects a backend once and rejects incomplete configuration or incomplete imports without SQLite fallback", async () => {
    expect(storageConfig({})).toMatchObject({ provider: "sqlite" });
    for (const endpoint of ["http://host", "https://host/database", "https://user:password@host", "https://host/?key=secret"]) {
      expect(() => storageConfig({ HOMEATLAS_STORAGE_PROVIDER: "cosmos", HOMEATLAS_COSMOS_ENDPOINT: endpoint, HOMEATLAS_COSMOS_KEY: "test" })).toThrow();
    }
    expect(() => storageConfig({ HOMEATLAS_STORAGE_PROVIDER: "cosmos" })).toThrow();
    delete globals.homeAtlasRecords;
    const local = records();
    expect((await local).kind).toBe("sql");
    configureCosmos();
    expect(records()).toBe(local);
    await globals.homeAtlasDb?.close();
    delete globals.homeAtlasDb;
    expect(() => createDriver(storageConfig())).toThrow("SQL");
    const connect = vi.spyOn(cosmos, "connectCosmos").mockResolvedValue(store);
    delete globals.homeAtlasRecords;
    const selected = records();
    expect(records()).toBe(selected);
    expect((await selected).kind).toBe("cosmos");
    expect(connect).toHaveBeenCalledOnce();
    await store.markMigration("loading");
    delete globals.homeAtlasRecords;
    await expect(records()).rejects.toThrow("incomplete");
    expect(globals.homeAtlasDb).toBeUndefined();
  });
  it("rolls back callbacks and oversized batches, and enforces unique email and parent identities", async () => {
    const id = await user();
    await expect(store.operation(async connection => {
      await connection.update("users", { id }, { name: "Must roll back" });
      await recordAudit(id, id, "rollback-test", id);
      throw new Error("Intentional rollback");
    })).rejects.toThrow("Intentional rollback");
    expect((await store.get("users", { id }))?.name).toBe("user");
    expect(await store.all("audit")).toEqual([]);
    const attempts = await Promise.all(Array.from({ length: 3 }, () => store.insert("users", {
      id: randomUUID(), name: "Unique", email: "unique@example.test", password: "test", role: "user",
    }, true)));
    expect(attempts.filter(Boolean)).toHaveLength(1);
    await expect(store.insert("favorites", { user_id: "missing", listing_id: "ha-01" })).rejects.toThrow("Account not found");
    await expect(store.insert("users", { id: randomUUID(), name: "Incomplete" })).rejects.toThrow();
    await expect(store.operation(async connection => {
      for (let n = 0; n < 101; n++) await connection.insert("saved_searches", {
        id: String(n), user_id: id, name: "Test", query: "", created_at: new Date().toISOString(),
      });
    })).rejects.toThrow("batch limit");
    expect(await store.all("saved_searches")).toEqual([]);
  });
  it("retries guarded reads and native message conflicts without duplicate messages or backwards read positions", async () => {
    const { owner, buyer, id } = await thread();
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    let calls = 0;
    const guarded = store.operation(async connection => {
      const row = await connection.get("users", { id: owner });
      calls++;
      entered.resolve();
      await resume.promise;
      await connection.update("users", { id: owner }, { name: `${row?.name}-guarded` });
    });
    await entered.promise;
    await store.update("users", { id: owner }, { name: "Concurrent" });
    resume.resolve();
    await guarded;
    expect(calls).toBe(2);
    expect((await store.get("users", { id: owner }))?.name).toBe("Concurrent-guarded");
    const input = { message: "Idempotent reply", clientId: randomUUID() };
    const replies = await Promise.all(Array.from({ length: 3 }, () => sendMessage(id, owner, input, audit(owner))));
    expect(new Set(replies.map(reply => reply.id)).size).toBe(1);
    await expect(sendMessage(id, owner, { ...input, message: "Different text" }, audit(owner))).rejects.toThrow("different details");
    const detail = await conversationDetail(id, buyer);
    expect(detail.messages).toHaveLength(2);
    await Promise.all(detail.messages.map(message => readConversation(id, buyer, message.id)));
    expect((await listConversations(buyer, 0)).conversations[0].unread).toBe(0);
    expect(container.queries.some(query => query.includes("TOP 50") && query.includes("ORDER BY"))).toBe(true);
    const parentRead = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const child = store.operation(async connection => {
      await connection.insert("favorites", { user_id: owner, listing_id: "ha-01" });
      parentRead.resolve();
      await release.promise;
    });
    const rejected = expect(child).rejects.toThrow("Account not found");
    await parentRead.promise;
    await store.deleteUser(owner);
    release.resolve();
    await rejected;
    expect(await store.all("favorites")).toEqual([]);
  });
  it("serializes photo quota checks and expires sessions without expiring accounts", async () => {
    const owner = await user(), priorPhoto = randomUUID();
    await store.insert("media_files", { id: priorPhoto, owner_id: owner, content_type: "image/png",
      file_path: imageFilePath(owner, priorPhoto, "image/png"), byte_size: 100 * 1024 * 1024 - image.length, created_at: new Date().toISOString() });
    const upload = () => {
      const form = new FormData();
      form.set("file", new File([image], "test.png", { type: "image/png" }));
      return uploadImage(new NextRequest("http://localhost/api/media", { method: "POST", body: form }), owner);
    };
    const outcomes = await Promise.allSettled([upload(), upload()]);
    expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
    const successful = outcomes.find(outcome => outcome.status === "fulfilled");
    if (successful?.status !== "fulfilled") throw new Error("Expected one successful upload.");
    expect((await readStoredImage(successful.value.url.slice("/api/media/".length))).bytes).toEqual(image);
    expect(await store.all("media_files")).toHaveLength(2);
    await store.insert("sessions", { token: tokenHash("expired"), user_id: owner, expires: Date.now() - 1000 });
    jar.set("homeatlas_session", "expired");
    expect(await currentSession()).toBeNull();
    expect(container.documents.get(identity("sessions", { token: tokenHash("expired") }))?.ttl).toBe(1);
    expect(container.documents.get(identity("users", { id: owner }))?.ttl).toBeUndefined();
  });
  it("resumes large-account cleanup after failure while blocking access and preserving sample tombstones and other accounts", async () => {
    const { owner, buyer, id } = await thread();
    const admin = await user(undefined, "admin"), photo = randomUUID();
    await storeImage(store, owner, "image/png", image, photo);
    await store.insert("sessions", { token: tokenHash("admin"), user_id: admin, impersonated_user_id: owner, expires: Date.now() + 50000 });
    for (let page = 0; page < 6; page++) await store.operation(async connection => {
      for (let n = 0; n < 20; n++) await connection.insert("messages", {
        conversation_id: id, sender_id: buyer, body: "Long history", client_id: randomUUID(), created_at: new Date().toISOString(),
      });
    });
    container.failAt = container.calls + 2;
    await expect(store.deleteUser(owner)).rejects.toThrow("outage");
    expect(await store.get("users", { id: owner })).toBeUndefined();
    expect(await publicListing("ha-01")).toBeUndefined();
    expect((await listConversations(buyer, 0)).conversations).toEqual([]);
    await expect(readStoredImage(photo)).rejects.toThrow("Photo not found");
    await expect(sendMessage(id, buyer, { message: "Blocked", clientId: randomUUID() }, audit(buyer))).rejects.toThrow("Account not found");
    jar.set("homeatlas_session", "admin");
    expect(await currentSession()).toMatchObject({ actor: { id: admin }, user: { id: admin } });
    const recovered = new cosmos.CosmosRecords(container);
    vi.spyOn(cosmos, "connectCosmos").mockResolvedValue(recovered);
    configureCosmos();
    delete globals.homeAtlasRecords;
    await records();
    expect(await recovered.get("users", { id: buyer })).toBeDefined();
    for (const table of ["messages", "conversations", "property_listings", "media_files"] as const) expect(await recovered.all(table)).toEqual([]);
    expect(await recovered.all("assigned_sample_properties")).toHaveLength(18);
    expect(await recovered.all("audit")).not.toHaveLength(0);
    await expect(readFile(absoluteImagePath(imageFilePath(owner, photo, "image/png")))).rejects.toThrow("ENOENT");
    expect(container.maximumBatch).toBeLessThanOrEqual(100);
  });
});

describe("Cosmos import and existing HTTP contracts", () => {
  it("verifies read-only SQLite imports, photo bytes and sequences, and rejects nonempty or incomplete destinations", async () => {
    const filename = join(directory, "source.sqlite"), sourceMedia = process.env.HOMEATLAS_MEDIA_DIR!;
    const source = new Database(createDriver({ provider: "sqlite", filename }), (connection, dialect) => initializeDatabase(connection, dialect, false));
    globals.homeAtlasDb = source;
    delete globals.homeAtlasRecords;
    const owner = randomUUID(), buyer = randomUUID(), photo = randomUUID();
    for (const id of [owner, buyer]) await source.prepare("INSERT INTO users (id,name,email,password) VALUES (?, 'Test', ?, ?)").run(id, `${id}@example.test`, hashPassword(password));
    await storeImage(source, owner, "image/png", image, photo);
    await assignSampleProperties(owner, audit(owner));
    const conversation = await startConversation(buyer, "ha-01", { message: "Preserved", clientId: randomUUID() }, audit(buyer));
    const first = (await conversationDetail(conversation.id, owner)).messages[0];
    await readConversation(conversation.id, owner, first.id);
    await source.close();
    delete globals.homeAtlasDb;
    process.env.HOMEATLAS_MEDIA_DIR = join(directory, "destination-media");
    const counts = await migrateSQLiteToCosmos(filename, store, sourceMedia);
    globals.homeAtlasRecords = Promise.resolve(store);
    const original = new DatabaseSync(filename, { readOnly: true });
    try {
      for (const table of storageTables) expect(counts[table]).toBe(Number(original.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count));
      expect((await store.get("users", { id: owner }))?.password).toBe(original.prepare("SELECT password FROM users WHERE id = ?").get(owner)?.password);
    } finally { original.close(); }
    expect((await readStoredImage(photo)).bytes).toEqual(image);
    expect((await listConversations(owner, 0)).conversations[0].unread).toBe(0);
    expect((await sendMessage(conversation.id, owner, { message: "After import", clientId: randomUUID() }, audit(owner))).id).toBeGreaterThan(first.id);
    expect(await store.migrationState()).toBe("complete");
    await expect(migrateSQLiteToCosmos(filename, store, sourceMedia)).rejects.toThrow("not empty");
    const partialContainer = new TestCosmosContainer(), partial = new cosmos.CosmosRecords(partialContainer);
    partialContainer.failAt = 3;
    await expect(migrateSQLiteToCosmos(filename, partial, sourceMedia)).rejects.toThrow("outage");
    expect(await partial.migrationState()).toBe("loading");
    await unlink(absoluteImagePath(imageFilePath(owner, photo, "image/png"), sourceMedia));
    const empty = new cosmos.CosmosRecords(new TestCosmosContainer());
    await expect(migrateSQLiteToCosmos(filename, empty, sourceMedia)).rejects.toThrow("ENOENT");
    expect(await empty.migrationState()).toBeUndefined();
    expect(await empty.all("users")).toEqual([]);
  });
  it("keeps signup, collections, inquiry retries, admin profiles and workspace response shapes unchanged", async () => {
    const signup = await api("POST", "auth", { action: "signup", name: "Test buyer", email: "buyer@example.test", password });
    expect(signup.status).toBe(200);
    expect((await api("POST", "auth", { action: "signup", name: "Duplicate", email: "buyer@example.test", password })).status).toBe(409);
    const saved = await api("POST", "saved-searches", { name: "Test search", query: "mode=buy" });
    expect(saved.status).toBe(201);
    expect((await api("PUT", "favorites/ha-01")).status).toBe(200);
    const me = await (await api("GET", "me")).json();
    expect(me.favorites).toEqual(["ha-01"]);
    expect(me.searches[0]).toMatchObject({ name: "Test search", createdAt: expect.any(String) });
    expect(me.searches[0]).not.toHaveProperty("created_at");
    const key = randomUUID();
    const inquiry = { listingId: "ha-01", name: "Test buyer", email: "buyer@example.test", phone: "",
      message: "Please share details.", kind: "contact", tourDate: null, acknowledged: true };
    const first = await api("POST", "inquiries", inquiry, { "idempotency-key": key });
    const retry = await api("POST", "inquiries", inquiry, { "idempotency-key": key });
    expect(first.status).toBe(202);
    expect(await retry.json()).toEqual(await first.json());
    expect((await api("POST", "inquiries", { ...inquiry, message: "Different details" }, { "idempotency-key": key })).status).toBe(409);
    const admin = await user(undefined, "admin");
    expect((await api("POST", "auth", { action: "login", email: `${admin}@example.test`, password })).status).toBe(200);
    const created = await api("POST", "admin/users", { name: "Fictional owner", email: "owner@example.test", role: "user" });
    expect(created.status).toBe(201);
    expect((await created.json()).user).toMatchObject({ role: "user", isFictional: true });
    const workspace = await (await api("GET", "workspace")).json();
    expect(workspace.leads[0]).toMatchObject({ listingId: "ha-01", tourDate: null, createdAt: expect.any(String) });
    expect(workspace.leads[0]).not.toHaveProperty("listing_id");
    process.env.HOMEATLAS_ADMIN_EMAIL = `${admin}@example.test`;
    process.env.HOMEATLAS_ADMIN_PASSWORD = "Different-bootstrap-password";
    const encoded = (await store.get("users", { id: admin }))?.password;
    await bootstrapRecords(store);
    expect((await store.get("users", { id: admin }))?.password).toBe(encoded);
  });
});
