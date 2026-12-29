import { z } from "zod";
import { SqlRecords, type Records } from "./records";
import { connectCosmos } from "./cosmos-records";
import { storageConfig } from "./storage-config";
import { db, hashPassword } from "./db";
import { migratePropertyRecords } from "./property-migration";

const globals = globalThis as typeof globalThis & { homeAtlasRecords?: Promise<Records> };
export async function bootstrapRecords(records: Records) {
  for (const role of ["admin", "broker"] as const) {
    const email = (role === "admin" ? process.env.HOMEATLAS_ADMIN_EMAIL
      : process.env.HOMEATLAS_BROKER_EMAIL || process.env.HOMEATLAS_PARTNER_EMAIL)?.trim().toLowerCase();
    const password = role === "admin" ? process.env.HOMEATLAS_ADMIN_PASSWORD
      : process.env.HOMEATLAS_BROKER_PASSWORD || process.env.HOMEATLAS_PARTNER_PASSWORD;
    if (!email && !password) continue;
    if (!email || !z.email().safeParse(email).success || !password || password.length < 12 || password.length > 128) {
      throw new Error(`${role} setup requires a valid email and a password of 12 to 128 characters.`);
    }
    await records.operation(async connection => {
      const existing = await connection.get("users", { email });
      if (existing && existing.role !== role) throw new Error(`${role} bootstrap email belongs to another role. Use a separate email.`);
      if (!existing) await connection.insert("users", {
        id: crypto.randomUUID(), name: role === "admin" ? "Site administrator" : "Demo broker",
        email, password: hashPassword(password), role,
      });
    });
  }
}
export function records(): Promise<Records> {
  if (globals.homeAtlasRecords) return globals.homeAtlasRecords;
  const config = storageConfig();
  if (config.provider !== "cosmos") {
    db();
    const store = new SqlRecords();
    globals.homeAtlasRecords = migratePropertyRecords(store).then(() => store);
    void globals.homeAtlasRecords.catch(() => undefined);
    return globals.homeAtlasRecords;
  }
  globals.homeAtlasRecords = connectCosmos(config).then(async store => {
    try {
      if (await store.migrationState() === "loading") throw new Error("Cosmos import is incomplete. Use a fresh empty container before retrying the import.");
      await store.resumeDeletions();
      await bootstrapRecords(store);
      await migratePropertyRecords(store);
      return store;
    } catch (error) { store.close(); throw error; }
  });
  void globals.homeAtlasRecords.catch(() => undefined);
  return globals.homeAtlasRecords;
}
