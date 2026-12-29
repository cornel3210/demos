import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createDriver, Database, postgresSql } from "../src/lib/database";
import { initializeDatabase, hashPassword, recordAudit, userColumns, userSchema } from "../src/lib/db";
import { storageConfig } from "../src/lib/storage-config";
import { migrateSQLite, storageTables } from "../src/lib/storage-migration";
import { assignSampleProperties, ownedListing, publicListing } from "../src/lib/property-store";
import { conversationDetail, listConversations, readConversation, sendMessage, startConversation } from "../src/lib/messaging";
import { storeImage, readStoredImage } from "../src/lib/media";
import { absoluteImagePath, imageFilePath } from "../src/lib/media-files";
import { readFile, unlink, writeFile } from "node:fs/promises";

const globals = globalThis as typeof globalThis & { homeAtlasDb?: Database };
const priorMedia = process.env.HOMEATLAS_MEDIA_DIR;
const owner = randomUUID(), buyer = randomUUID(), imageId = randomUUID();
const password = hashPassword("Synthetic-cloud-test-password");
const image = Buffer.from([137, 80, 78, 71, 0, 1, 2, 255]);
let directory: string, filename: string, source: Database, target: Database, engine: PGlite, server: PGLiteSocketServer;
let conversationId: string;
let sourceClosed = false;
const audit = (action: string, id: string) => recordAudit(owner, owner, action, id);
beforeAll(async () => {
  directory = mkdtempSync(join(process.cwd(), "data", "cloud-test-"));
  filename = join(directory, "source.sqlite");
  process.env.HOMEATLAS_MEDIA_DIR = join(directory, "media");
  source = new Database(createDriver({ provider: "sqlite", filename }),
    (connection, dialect) => initializeDatabase(connection, dialect, false));
  globals.homeAtlasDb = source;
  for (const [id, name] of [[owner, "Cloud owner"], [buyer, "Cloud buyer"]]) {
    await source.prepare("INSERT INTO users (id,name,email,password,role,profile_details) VALUES (?, ?, ?, ?, 'user', ?)")
      .run(id, name, `${id}@example.test`, password, JSON.stringify({ company: "Test Realty", budgetMax: 800000, avatarUrl: `/api/media/${imageId}` }));
  }
  await storeImage(source, owner, "image/png", image, imageId);
  await assignSampleProperties(owner, audit);
  await source.prepare("UPDATE property_listings SET status = 'withdrawn' WHERE id = 'ha-02'").run();
  await source.prepare("INSERT INTO favorites VALUES (?, 'ha-01')").run(buyer);
  await source.prepare("INSERT INTO sessions (token,user_id,expires,impersonated_user_id) VALUES ('hashed-test-token', ?, ?, NULL)").run(owner, Date.now() + 86400000);
  await source.prepare("INSERT INTO saved_searches VALUES ('test-search', ?, 'Garden', 'mode=buy', ?)").run(buyer, new Date().toISOString());
  await source.prepare("INSERT INTO reports VALUES ('test-report','ha-01','Other','Test details', ?)").run(new Date().toISOString());
  await source.prepare("INSERT INTO rate_limits VALUES ('test-key', 1, ?)").run(Date.now() + 50000);
  await source.prepare(`INSERT INTO leads (id,listing_id,user_id,name,email,phone,message,kind,created_at,idempotency_key,payload_hash)
    VALUES ('test-lead','ha-01',?,'Test','synthetic@example.test','','Test inquiry','contact',?,'test-key','test-hash')`).run(buyer, new Date().toISOString());
  conversationId = (await startConversation(buyer, "ha-01", { message: "Initial message", clientId: randomUUID() }, audit)).id;
  const first = (await conversationDetail(conversationId, owner)).messages[0];
  await readConversation(conversationId, owner, first.id);
  await sendMessage(conversationId, owner, { message: "Owner reply", clientId: randomUUID() }, audit);
  await source.close();
  sourceClosed = true;
  engine = await PGlite.create();
  server = new PGLiteSocketServer({ db: engine, host: "127.0.0.1", port: 0, maxConnections: 10 });
  await server.start();
  target = new Database(createDriver(storageConfig({
    HOMEATLAS_STORAGE_PROVIDER: "gcp",
    HOMEATLAS_DATABASE_URL: `postgresql://postgres:postgres@${server.getServerConn()}/postgres`,
    HOMEATLAS_DATABASE_TRANSPORT: "gcp-proxy",
    HOMEATLAS_DATABASE_POOL_SIZE: "1",
  })), (connection, dialect) => initializeDatabase(connection, dialect, false));
  globals.homeAtlasDb = target;
}, 60000);
afterAll(async () => {
  if (source && !sourceClosed) await source.close();
  if (target) await target.close();
  if (server) await server.stop();
  if (engine) await engine.close();
  delete globals.homeAtlasDb;
  if (priorMedia === undefined) delete process.env.HOMEATLAS_MEDIA_DIR;
  else process.env.HOMEATLAS_MEDIA_DIR = priorMedia;
  if (directory) rmSync(directory, { recursive: true, force: true });
});

describe("deployment configuration", () => {
  it("supports all providers without weakening TLS or silently falling back to SQLite", () => {
    for (const provider of ["azure", "aws", "gcp"]) {
      expect(storageConfig({ HOMEATLAS_STORAGE_PROVIDER: provider, HOMEATLAS_DATABASE_URL: "postgresql://user:password@database.example.test/homeatlas" }))
        .toMatchObject({ provider, ssl: { rejectUnauthorized: true } });
      expect(() => storageConfig({ HOMEATLAS_STORAGE_PROVIDER: provider })).toThrow("requires");
      expect(() => storageConfig({ HOMEATLAS_STORAGE_PROVIDER: provider, HOMEATLAS_DATABASE_URL: "postgresql://user:password@host/db?sslmode=no-verify" })).toThrow("URL parameters");
    }
    expect(() => storageConfig({ HOMEATLAS_STORAGE_PROVIDER: "other" })).toThrow("must be");
    expect(() => storageConfig({ HOMEATLAS_STORAGE_PROVIDER: "azure", HOMEATLAS_DATABASE_URL: "postgresql://user:password@127.0.0.1/db", HOMEATLAS_DATABASE_TRANSPORT: "gcp-proxy" })).toThrow("loopback");
    expect(() => storageConfig({ HOMEATLAS_STORAGE_PROVIDER: "gcp", HOMEATLAS_DATABASE_URL: "postgresql://user:password@remote.test/db", HOMEATLAS_DATABASE_TRANSPORT: "gcp-proxy" })).toThrow("loopback");
    expect(postgresSql("SELECT '?', ?, \"?\", 'it''s ?', ? -- ?\n/* ? */")).toBe("SELECT '?', $1, \"?\", 'it''s ?', $2 -- ?\n/* ? */");
  });
  it("rejects TLS connections to a plaintext server instead of reconnecting insecurely", async () => {
    const strict = new Database(createDriver(storageConfig({
      HOMEATLAS_STORAGE_PROVIDER: "aws", HOMEATLAS_DATABASE_URL: `postgresql://postgres:postgres@${server.getServerConn()}/postgres`,
    })), async () => {});
    await expect(strict.prepare("SELECT 1").get()).rejects.toThrow();
    await strict.close().catch(() => undefined); // Initialization was deliberately rejected.
  });
  it("does not interleave unrelated SQLite requests into an asynchronous transaction", async () => {
    const local = new Database(createDriver({ provider: "sqlite", filename: join(directory, "queue.sqlite") }),
      (connection, dialect) => initializeDatabase(connection, dialect, false));
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    try {
      const failed = local.transaction(async connection => {
        await connection.prepare("INSERT INTO users (id,name,email,password) VALUES ('rollback','Test','rollback@example.test','test')").run();
        entered.resolve();
        await resume.promise;
        throw new Error("Intentional SQLite rollback");
      });
      const rejection = expect(failed).rejects.toThrow("Intentional SQLite rollback");
      await entered.promise;
      const outside = local.prepare("INSERT INTO users (id,name,email,password) VALUES ('outside','Test','outside@example.test','test')").run();
      resume.resolve();
      await rejection;
      await outside;
      expect(await local.prepare("SELECT id FROM users ORDER BY id").all()).toEqual([{ id: "outside" }]);
    } finally { resume.resolve(); await local.close(); }
  });
});

describe("real PostgreSQL wire-protocol persistence and migration", () => {
  it("rejects a nonempty target and rolls back an invalid source without changing the source", async () => {
    await target.prepare("INSERT INTO users (id,name,email,password) VALUES ('blocker','Test','blocker@example.test','test')").run();
    await expect(migrateSQLite(filename, target)).rejects.toThrow("not empty");
    await target.prepare("DELETE FROM users WHERE id = 'blocker'").run();
    const native = new DatabaseSync(filename);
    try {
      native.exec("PRAGMA foreign_keys = OFF");
      native.prepare("INSERT INTO favorites VALUES ('missing-user','ha-01')").run();
      await expect(migrateSQLite(filename, target)).rejects.toThrow();
      for (const table of storageTables) expect((await target.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get())?.count).toBe(0);
      expect(native.prepare("SELECT COUNT(*) AS count FROM users").get()?.count).toBe(2);
      native.prepare("DELETE FROM favorites WHERE user_id = 'missing-user'").run();
    } finally { native.close(); }
  });
  it("rolls back when a source photo is missing and also imports legacy SQLite blobs without editing the source", async () => {
    const relative = imageFilePath(owner, imageId, "image/png");
    const filePath = absoluteImagePath(relative);
    await unlink(filePath);
    try {
      await expect(migrateSQLite(filename, target)).rejects.toThrow("ENOENT");
      for (const table of storageTables) expect((await target.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get())?.count).toBe(0);
    } finally { await writeFile(filePath, image); }
    const legacy = new DatabaseSync(filename);
    try {
      legacy.exec("CREATE TABLE media (id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,content_type TEXT NOT NULL,bytes BLOB NOT NULL,created_at TEXT NOT NULL)");
      await expect(migrateSQLite(filename, target)).rejects.toThrow("both legacy and file-backed");
      legacy.exec("DROP TABLE media");
      legacy.exec("ALTER TABLE media_files RENAME TO photo_metadata_backup");
      legacy.exec("CREATE TABLE media (id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,content_type TEXT NOT NULL,bytes BLOB NOT NULL,created_at TEXT NOT NULL)");
      const row = legacy.prepare("SELECT created_at FROM photo_metadata_backup WHERE id = ?").get(imageId);
      legacy.prepare("INSERT INTO media VALUES (?, ?, 'image/png', ?, ?)").run(imageId, owner, image, String(row?.created_at));
      const counts = await migrateSQLite(filename, target);
      expect(counts.media_files).toBe(1);
      expect((await readStoredImage(imageId)).bytes).toEqual(image);
      expect(Buffer.from(legacy.prepare("SELECT bytes FROM media WHERE id = ?").get(imageId)?.bytes as Uint8Array)).toEqual(image);
      for (const table of [...storageTables].reverse()) await target.prepare(`DELETE FROM ${table}`).run();
    } finally {
      legacy.exec("DROP TABLE media; ALTER TABLE photo_metadata_backup RENAME TO media_files");
      legacy.close();
    }
  });
  it("preserves every table, password, profile, image, posting, session, read position and audit", async () => {
    process.env.HOMEATLAS_MEDIA_DIR = join(directory, "cloud-media");
    const counts = await migrateSQLite(filename, target);
    const original = new DatabaseSync(filename, { readOnly: true });
    try {
      for (const table of storageTables) {
        expect(counts[table]).toBe(Number(original.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count));
        const normalize = (rows: Record<string, unknown>[]) => rows.map(row => Object.fromEntries(
          Object.entries(row).map(([key, value]) => [key, value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value]),
        )).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        expect(normalize(await target.prepare(`SELECT * FROM ${table}`).all())).toEqual(normalize(original.prepare(`SELECT * FROM ${table}`).all()));
      }
    } finally { original.close(); }
    expect(userSchema.parse(await target.prepare(`SELECT ${userColumns} FROM users WHERE id = ?`).get(owner))).toMatchObject({ company: "Test Realty", budgetMax: 800000 });
    expect((await target.prepare("SELECT password FROM users WHERE id = ?").get(owner))?.password).toBe(password);
    expect((await readStoredImage(imageId)).bytes).toEqual(image);
    expect(await publicListing("ha-02")).toBeUndefined();
    expect(await ownedListing("ha-02", owner)).toMatchObject({ status: "withdrawn" });
    expect((await conversationDetail(conversationId, buyer)).messages).toHaveLength(2);
    expect((await listConversations(buyer, 0)).conversations[0].unread).toBe(1);
    expect((await listConversations(owner, 0)).conversations[0].unread).toBe(0);
    await expect(migrateSQLite(filename, target)).rejects.toThrow("not empty");
  });
  it("keeps pooled transactions, audit writes, retries, message sequences and read positions consistent", async () => {
    await expect(target.transaction(async connection => {
      await connection.prepare("UPDATE users SET name = 'Rolled back' WHERE id = ?").run(owner);
      await recordAudit(owner, owner, "rollback-test", "test");
      throw new Error("Intentional rollback");
    })).rejects.toThrow("Intentional rollback");
    expect((await target.prepare("SELECT name FROM users WHERE id = ?").get(owner))?.name).toBe("Cloud owner");
    expect(await target.prepare("SELECT id FROM audit WHERE action = 'rollback-test'").get()).toBeUndefined();
    const message = { message: "Concurrent retry", clientId: randomUUID() };
    const retries = await Promise.all(Array.from({ length: 3 }, () => startConversation(buyer, "ha-01", message, audit)));
    expect(new Set(retries.map(result => result.id))).toEqual(new Set([conversationId]));
    const detail = await conversationDetail(conversationId, owner);
    expect(detail.messages).toHaveLength(3);
    expect(detail.messages[2].id).toBeGreaterThan(detail.messages[1].id);
    await readConversation(conversationId, owner, detail.messages[2].id);
    await readConversation(conversationId, owner, detail.messages[0].id);
    expect((await listConversations(owner, 0)).conversations[0].unread).toBe(0);
    await expect(conversationDetail(conversationId, randomUUID())).rejects.toThrow("not found");
  });
  it("exports existing PostgreSQL BYTEA photos and removes the legacy binary table", async () => {
    const id = randomUUID();
    await target.close();
    await engine.exec("CREATE TABLE media (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, content_type TEXT NOT NULL, bytes BYTEA NOT NULL, created_at TEXT NOT NULL)");
    await engine.query("INSERT INTO media VALUES ($1,$2,'image/png',$3,$4)", [id, owner, image, new Date().toISOString()]);
    target = new Database(createDriver(storageConfig({
      HOMEATLAS_STORAGE_PROVIDER: "gcp",
      HOMEATLAS_DATABASE_URL: `postgresql://postgres:postgres@${server.getServerConn()}/postgres`,
      HOMEATLAS_DATABASE_TRANSPORT: "gcp-proxy",
      HOMEATLAS_DATABASE_POOL_SIZE: "1",
    })), (connection, dialect) => initializeDatabase(connection, dialect, false));
    globals.homeAtlasDb = target;
    expect((await readStoredImage(id)).bytes).toEqual(image);
    expect(await readFile(absoluteImagePath(imageFilePath(owner, id, "image/png")))).toEqual(image);
    expect(await target.prepare("SELECT table_name FROM information_schema.tables WHERE table_name = 'media'").get()).toBeUndefined();
  });
});
