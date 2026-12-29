import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export type StorageConfig =
  | { provider: "sqlite"; filename: string }
  | { provider: "cosmos"; endpoint: string; key: string; database: string; container: string }
  | { provider: "azure" | "aws" | "gcp"; connectionString: string; ssl: false | { rejectUnauthorized: true; ca?: string }; poolSize: number };

export function storageConfig(env: Readonly<Record<string, string | undefined>> = process.env): StorageConfig {
  const provider = env.HOMEATLAS_STORAGE_PROVIDER || "sqlite";
  if (provider === "sqlite") {
    return { provider, filename: resolve(/* turbopackIgnore: true */ env.HOMEATLAS_DB || "data/homeatlas.sqlite") };
  }
  if (provider === "cosmos") {
    let endpoint: URL;
    try { endpoint = new URL(env.HOMEATLAS_COSMOS_ENDPOINT || ""); }
    catch { throw new Error("Cosmos storage requires HOMEATLAS_COSMOS_ENDPOINT."); }
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/") {
      throw new Error("Cosmos endpoint must be an HTTPS account endpoint without credentials, paths or query parameters.");
    }
    const key = env.HOMEATLAS_COSMOS_KEY;
    if (!key?.trim()) throw new Error("Cosmos storage requires HOMEATLAS_COSMOS_KEY.");
    const database = env.HOMEATLAS_COSMOS_DATABASE || "homeatlas";
    const container = env.HOMEATLAS_COSMOS_CONTAINER || "records";
    for (const name of [database, container]) {
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(name)) throw new Error("Cosmos database and container names must use letters, numbers, hyphens or underscores.");
    }
    return { provider, endpoint: endpoint.toString(), key, database, container };
  }
  if (provider !== "azure" && provider !== "aws" && provider !== "gcp") {
    throw new Error("HOMEATLAS_STORAGE_PROVIDER must be sqlite, cosmos, azure, aws or gcp.");
  }
  let url: URL;
  try { url = new URL(env.HOMEATLAS_DATABASE_URL || ""); }
  catch { throw new Error("Cloud storage requires HOMEATLAS_DATABASE_URL with a PostgreSQL connection URL."); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2) {
    throw new Error("HOMEATLAS_DATABASE_URL must identify a PostgreSQL host and database.");
  }
  // Connection-string TLS options override node-postgres's ssl object.
  if (url.search || url.hash) throw new Error("Put TLS settings in HOMEATLAS_DATABASE_* variables, not URL parameters or fragments.");
  const poolSize = Number(env.HOMEATLAS_DATABASE_POOL_SIZE || "5");
  if (!Number.isInteger(poolSize) || poolSize < 1 || poolSize > 50) throw new Error("Database pool size must be an integer from 1 to 50.");
  const transport = env.HOMEATLAS_DATABASE_TRANSPORT || "tls";
  let ssl: Extract<StorageConfig, { connectionString: string }>["ssl"];
  if (transport === "gcp-proxy") {
    if (provider !== "gcp" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
      throw new Error("gcp-proxy transport is only allowed for a loopback Google Cloud SQL Auth Proxy.");
    }
    if (env.HOMEATLAS_DATABASE_CA_FILE) throw new Error("The Cloud SQL Auth Proxy manages upstream TLS; remove HOMEATLAS_DATABASE_CA_FILE.");
    ssl = false;
  } else if (transport === "tls") {
    ssl = { rejectUnauthorized: true };
    if (env.HOMEATLAS_DATABASE_CA_FILE) {
      ssl.ca = readFileSync(resolve(/* turbopackIgnore: true */ env.HOMEATLAS_DATABASE_CA_FILE), "utf8");
    }
  } else throw new Error("Database transport must be tls or gcp-proxy.");
  return { provider, connectionString: url.toString(), ssl, poolSize };
}
