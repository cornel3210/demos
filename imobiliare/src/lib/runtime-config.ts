import { storageConfig } from "./storage-config";

export type RuntimeConfig = { mode: "local" } | {
  mode: "aks"; appUrl: string; blobEndpoint: string; blobContainer: string;
};
const globals = globalThis as typeof globalThis & { homeAtlasRuntimeConfig?: RuntimeConfig };

export function parseRuntimeConfig(env: Readonly<Record<string, string | undefined>>): RuntimeConfig {
  const mode = env.HOMEATLAS_RUNTIME || "local";
  if (mode === "local") return { mode };
  if (mode !== "aks") throw new Error("HOMEATLAS_RUNTIME must be local or aks.");
  if (storageConfig(env).provider === "sqlite") {
    throw new Error("AKS mode requires a cloud database; SQLite on pod-local disk is not durable.");
  }
  let app: URL, endpoint: URL;
  try { app = new URL(env.HOMEATLAS_APP_URL || ""); }
  catch { throw new Error("AKS mode requires HOMEATLAS_APP_URL with the public HTTPS origin."); }
  if (app.protocol !== "https:" || app.username || app.password || app.pathname !== "/" || app.search || app.hash) {
    throw new Error("AKS mode requires HOMEATLAS_APP_URL with the public HTTPS origin.");
  }
  try { endpoint = new URL(env.HOMEATLAS_BLOB_ENDPOINT || ""); }
  catch { throw new Error("AKS mode requires HOMEATLAS_BLOB_ENDPOINT."); }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.pathname !== "/" ||
    endpoint.search || endpoint.hash || endpoint.port) {
    throw new Error("Blob endpoint must be an HTTPS account origin without credentials, paths, ports or query parameters.");
  }
  const blobContainer = env.HOMEATLAS_BLOB_CONTAINER || "photos";
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/.test(blobContainer) || blobContainer.includes("--")) {
    throw new Error("Blob container must be 3-63 lowercase letters, digits or single hyphens, starting and ending with a letter or digit.");
  }
  return { mode, appUrl: app.origin, blobEndpoint: endpoint.origin, blobContainer };
}

export function runtimeConfig(): RuntimeConfig {
  return globals.homeAtlasRuntimeConfig ??= parseRuntimeConfig(process.env);
}
