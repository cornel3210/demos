import { loadEnvConfig } from "@next/env";
import { createDriver, Database } from "../src/lib/database";
import { initializeDatabase } from "../src/lib/db";
import { storageConfig } from "../src/lib/storage-config";
import { migrateSQLite } from "../src/lib/storage-migration";
import { connectCosmos } from "../src/lib/cosmos-records";
import { migrateSQLiteToCosmos } from "../src/lib/cosmos-migration";
import { bootstrapRecords } from "../src/lib/persistence";

async function main() {
  loadEnvConfig(process.cwd());
  const [command, ...args] = process.argv.slice(2);
  if (!["check", "migrate"].includes(command) || (command === "check" && args.length)) {
    throw new Error("Usage: npm run storage:check OR npm run storage:migrate -- --from <SQLite file>");
  }
  if (command === "migrate" && !((args.length === 2 || args.length === 4) && args[0] === "--from" && (args.length === 2 || args[2] === "--media-from"))) {
    throw new Error("Specify the existing database: npm run storage:migrate -- --from data\\homeatlas.sqlite [--media-from <photo folder>]");
  }
  const config = storageConfig();
  if (command === "migrate" && config.provider === "sqlite") throw new Error("Configure a cosmos, azure, aws or gcp target before migration.");
  if (config.provider === "cosmos") {
    const store = await connectCosmos(config);
    try {
      if (command === "migrate") {
        const counts = await migrateSQLiteToCosmos(args[1], store, args[3]);
        console.log("Cosmos import verified and complete. Source unchanged. Imported row counts:", counts);
      } else {
        if (await store.migrationState() === "loading") throw new Error("Cosmos import is incomplete; use a fresh empty container before retrying.");
        await store.resumeDeletions();
        await bootstrapRecords(store);
        console.log("Storage ready: cosmos. Container, partition key, TTL and connection verified.");
      }
    } finally { store.close(); }
    return;
  }
  const database = new Database(createDriver(config),
    (connection, dialect) => initializeDatabase(connection, dialect, command !== "migrate"));
  try {
    if (command === "migrate") {
      const counts = await migrateSQLite(args[1], database, args[3]);
      console.log("Migration committed. Source unchanged. Imported row counts:", counts);
    } else {
      await database.prepare("SELECT 1 AS connected").get();
      console.log(`Storage ready: ${config.provider}. Schema initialized and connection verified.`);
    }
  } finally { await database.close(); }
}
void main().catch(error => {
  // Never print a connection URL, credentials or rows from a failed database operation.
  console.error("Storage operation failed:", error instanceof Error ? error.message.replace(/postgres(?:ql)?:\/\/\S+/gi, "[database URL]") : "Unknown failure");
  process.exitCode = 1;
});
