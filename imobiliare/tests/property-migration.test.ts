import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Database, createDriver } from "../src/lib/database";
import { initializeDatabase } from "../src/lib/db";
import { SqlRecords } from "../src/lib/records";
import { CosmosRecords } from "../src/lib/cosmos-records";
import { TestCosmosContainer } from "./cosmos-container";
import { migratePropertyRecords } from "../src/lib/property-migration";
import { storedListingPayload } from "../src/lib/property-schema";
import { parseFilters } from "../src/lib/search";

const legacy = {
  market: "ro", mode: "rent", price: 700, type: "Condo", address: "Strada Exemplului 12",
  neighborhood: "Titan", city: "București", zip: "032451", beds: 2, baths: 1.5, sqft: 65 / 0.09290304,
  yearBuilt: 2000, parking: 1, lot: "Not applicable", hoa: 25, pets: "Cats & dogs welcome",
  available: "Available now", fees: "Rental cost disclosure. ".repeat(35), lat: 44.42, lng: 26.16,
  photos: [`/api/media/${randomUUID()}`], description: "An original description that must survive migration unchanged.", highlights: ["Quiet location"],
};
for (const provider of ["sqlite", "cosmos"] as const) describe(`${provider} property schema migration`, () => {
  it("persists migration idempotently without changing ownership, IDs, withdrawal, timestamps or relationships", async () => {
    const database = provider === "sqlite" ? new Database(createDriver({ provider: "sqlite", filename: ":memory:" }),
      (connection, dialect) => initializeDatabase(connection, dialect, false)) : undefined;
    const store = database ? new SqlRecords(database) : new CosmosRecords(new TestCosmosContainer());
    try {
      const owner = randomUUID(), id = randomUUID(), search = randomUUID();
      await store.insert("users", { id: owner, name: "Migration owner", email: `${owner}@example.test`, password: "test" });
      const row = { id, owner_id: owner, payload: JSON.stringify(legacy), status: "withdrawn", created_at: "2025-01-01", updated_at: "2025-02-01" };
      await store.insert("property_listings", row);
      await store.insert("favorites", { user_id: owner, listing_id: id });
      await store.insert("saved_searches", { id: search, user_id: owner, name: "Local apartments", query: "rooms=3&beds=2&baths=1.5&type=Condo", created_at: row.created_at });
      expect(await migratePropertyRecords(store)).toBe(1);
      const migrated = await store.get("property_listings", { id });
      expect(migrated).toMatchObject({ ...row, payload: expect.any(String) });
      const payload = storedListingPayload(JSON.parse(String(migrated?.payload)));
      expect(payload).toMatchObject({
        schemaVersion: 2, market: "ro", photos: legacy.photos, description: legacy.description, highlights: legacy.highlights,
        details: { rooms: 3, usableAreaSqm: 65, bathrooms: 1.5, yearBuilt: 2000, parkingSpaces: 1, floor: 2 },
        terms: { fees: legacy.fees.trim(), hoaMonthly: 25, petPolicy: "cats-and-dogs", vat: { status: "unknown", rate: null } },
      });
      expect(payload.migration?.generatedFields).toContain("rooms");
      expect(payload.migration?.generatedFields).toContain("floor");
      expect(payload.migration?.generatedFields).not.toContain("bathrooms");
      expect(await store.get("favorites", { user_id: owner, listing_id: id })).toBeDefined();
      const saved = new URLSearchParams(String((await store.get("saved_searches", { id: search }))?.query));
      expect(saved.has("beds")).toBe(false);
      expect(saved.has("baths")).toBe(false);
      expect(parseFilters(saved, "ro")).toMatchObject({ rooms: 3, bathrooms: 1.5, type: "Condo" });
      expect(await migratePropertyRecords(store)).toBe(0);
      expect(await store.get("property_listings", { id })).toEqual(migrated);
      await store.update("property_listings", { id }, { payload: JSON.stringify({ ...legacy, schemaVersion: 3 }) });
      await expect(migratePropertyRecords(store)).rejects.toThrow("Unsupported property schema version");
      await store.update("property_listings", { id }, { payload: JSON.stringify({ ...legacy, sqft: -1 }) });
      await expect(migratePropertyRecords(store)).rejects.toThrow();
      expect(JSON.parse(String((await store.get("property_listings", { id }))?.payload)).sqft).toBe(-1);
    } finally { await database?.close(); }
  });
});
