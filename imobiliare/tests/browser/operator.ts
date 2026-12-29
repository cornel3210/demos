import { createDriver, Database } from "../../src/lib/database";
import { initializeDatabase } from "../../src/lib/db";
import { storageConfig } from "../../src/lib/storage-config";

export function operatorDatabase() {
  if (!process.env.HOMEATLAS_TEST_DB) throw new Error("Missing isolated test database.");
  process.env.HOMEATLAS_MEDIA_DIR = process.env.HOMEATLAS_TEST_MEDIA_DIR;
  const config = storageConfig({
    HOMEATLAS_STORAGE_PROVIDER: process.env.HOMEATLAS_TEST_PROVIDER || "sqlite",
    HOMEATLAS_DB: process.env.HOMEATLAS_TEST_DB,
    HOMEATLAS_DATABASE_URL: process.env.HOMEATLAS_TEST_DATABASE_URL,
    HOMEATLAS_DATABASE_POOL_SIZE: process.env.HOMEATLAS_TEST_POOL_SIZE,
    HOMEATLAS_DATABASE_TRANSPORT: process.env.HOMEATLAS_TEST_PROVIDER ? "gcp-proxy" : "tls",
  });
  return new Database(createDriver(config), (connection, dialect) => initializeDatabase(connection, dialect, false));
}
