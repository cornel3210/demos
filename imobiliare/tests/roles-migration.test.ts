import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { db, hashPassword, userColumns, userSchema } from "../src/lib/db";
import type { Database } from "../src/lib/database";

const globals = globalThis as typeof globalThis & { homeAtlasDb?: Database };
const prior = { db: process.env.HOMEATLAS_DB, email: process.env.HOMEATLAS_ADMIN_EMAIL, password: process.env.HOMEATLAS_ADMIN_PASSWORD };
let directory: string;
let path: string;
const adminPassword = randomBytes(24).toString("base64url");
beforeAll(async () => {
  mkdirSync("data", { recursive: true });
  directory = mkdtempSync(join(process.cwd(), "data", "migration-"));
  path = join(directory, "legacy.sqlite");
  process.env.HOMEATLAS_DB = path;
  process.env.HOMEATLAS_ADMIN_EMAIL = "migration-admin@example.test";
  process.env.HOMEATLAS_ADMIN_PASSWORD = adminPassword;
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'consumer');
    CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
    CREATE TABLE favorites (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, listing_id TEXT NOT NULL, PRIMARY KEY(user_id,listing_id));
    CREATE TABLE audit (id INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  (await legacy.prepare("INSERT INTO users VALUES ('legacy-user','Existing User','legacy-user@example.test',?,'consumer')").run(hashPassword("Existing-test-password")));
  (await legacy.prepare("INSERT INTO users VALUES ('legacy-broker','Existing Broker','legacy-broker@example.test',?,'partner')").run(hashPassword("Existing-test-password")));
  (await legacy.prepare("INSERT INTO sessions VALUES ('existing-token','legacy-user',?)").run(Date.now() + 86400000));
  legacy.exec("INSERT INTO favorites VALUES ('legacy-user','ha-01')");
  (await legacy.close());
});
afterAll(async () => {
  (await globals.homeAtlasDb?.close());
  delete globals.homeAtlasDb;
  for (const [key, value] of Object.entries({ HOMEATLAS_DB: prior.db, HOMEATLAS_ADMIN_EMAIL: prior.email, HOMEATLAS_ADMIN_PASSWORD: prior.password })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  unlinkSync(path);
  rmdirSync(directory);
});

describe("role and profile migrations", () => {
  it("preserves existing users, sessions and saves while migrating roles and adding an admin", async () => {
    const connection = db();
    const user = userSchema.parse((await connection.prepare(`SELECT ${userColumns} FROM users WHERE id = 'legacy-user'`).get()));
    expect(user).toMatchObject({ role: "user", name: "Existing User", phone: "", location: "", bio: "", isFictional: false, avatarUrl: "", company: "", budgetMax: null, preferredBeds: null });
    expect((await connection.prepare("SELECT role FROM users WHERE id = 'legacy-broker'").get())?.role).toBe("broker");
    expect((await connection.prepare("SELECT impersonated_user_id FROM sessions WHERE token = 'existing-token'").get())?.impersonated_user_id).toBeNull();
    expect((await connection.prepare("SELECT listing_id FROM favorites WHERE user_id = 'legacy-user'").get())?.listing_id).toBe("ha-01");
    expect((await connection.prepare("SELECT role FROM users WHERE email = 'migration-admin@example.test'").get())?.role).toBe("admin");
  });
  it("can reopen an already migrated database without duplicating admins or resetting passwords", async () => {
    const password = (await db().prepare("SELECT password FROM users WHERE email = 'migration-admin@example.test'").get())?.password;
    (await db().close());
    delete globals.homeAtlasDb;
    process.env.HOMEATLAS_ADMIN_PASSWORD = randomBytes(24).toString("base64url");
    const rows = (await db().prepare("SELECT password FROM users WHERE role = 'admin'").all());
    expect(rows).toHaveLength(1);
    expect(rows[0].password).toBe(password);
  });
});
