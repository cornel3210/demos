import { z } from "zod";
import type { Records } from "./records";
import { migrateLegacyInput } from "./legacy-property";
import { storedListingPayload } from "./property-schema";
import { parseFilters, serializeFilters } from "./search";
import { marketConfig } from "./market-config";

export async function migratePropertyRecords(store: Records) {
  let migrated = 0;
  for (const row of await store.all("property_listings")) {
    const raw = JSON.parse(z.string().parse(row.payload));
    if (raw?.schemaVersion === 2) {
      storedListingPayload(raw);
      continue;
    }
    if (raw?.schemaVersion !== undefined) throw new Error(`Unsupported property schema version: ${raw.schemaVersion}`);
    const payload = JSON.stringify(storedListingPayload(migrateLegacyInput(raw)));
    await store.operation(async connection => {
      // Compare the old payload so a concurrent editor or startup cannot be overwritten.
      migrated += await connection.update("property_listings", { id: row.id, payload: row.payload }, { payload });
    });
  }
  for (const row of await store.all("saved_searches")) {
    const query = z.string().parse(row.query);
    const params = new URLSearchParams(query);
    const market = z.enum(["us", "ro"]).parse(params.get("market") ?? (params.has("rooms") ? "ro" : params.has("bedrooms") ? "us" : marketConfig().market));
    const updated = serializeFilters(parseFilters(params, market));
    if (updated !== query) await store.operation(async connection => {
      await connection.update("saved_searches", { id: row.id, query }, { query: updated });
    });
  }
  if (migrated) console.info(`Migrated ${migrated} property listing(s) to schema v2; generated details require owner review.`);
  return migrated;
}
