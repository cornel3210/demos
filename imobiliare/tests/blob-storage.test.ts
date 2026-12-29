import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlobServiceClient, newPipeline, type ContainerClient, type IHttpClient, type WebResource } from "@azure/storage-blob";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { NextRequest } from "next/server";
import { parseRuntimeConfig, runtimeConfig, type RuntimeConfig } from "../src/lib/runtime-config";
import { absoluteImagePath, checkMediaStorage, imageFilePath, maxImageBytes, readImageFile, readOptionalImageFile, removeImageFiles, writeImageFile } from "../src/lib/media-files";
import { copyOwnedImage, readStoredImage, storeImage } from "../src/lib/media";
import { CosmosRecords } from "../src/lib/cosmos-records";
import { createDriver, Database } from "../src/lib/database";
import { initializeDatabase } from "../src/lib/db";
import { migrateSQLiteToCosmos } from "../src/lib/cosmos-migration";
import { importLocalPhotos } from "../src/lib/media-import";
import { tokenHash } from "../src/lib/auth";
import type { Records } from "../src/lib/records";
import { samplePhotoSources } from "../src/lib/listings";
import { GET as api } from "../src/app/api/[...path]/route";
import { GET as live } from "../src/app/api/health/live/route";
import { GET as ready } from "../src/app/api/health/ready/route";
import startupConfig from "../next.config";
import { TestCosmosContainer } from "./cosmos-container";

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({ cookies: async () => ({
  get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined,
  set: (key: string, value: string) => jar.set(key, value),
  delete: (key: string) => jar.delete(key),
}) }));
const globals = globalThis as typeof globalThis & {
  homeAtlasRuntimeConfig?: RuntimeConfig; homeAtlasBlobContainer?: ContainerClient; homeAtlasRecords?: Promise<Records>;
};
const env = {
  HOMEATLAS_RUNTIME: "aks", HOMEATLAS_STORAGE_PROVIDER: "cosmos",
  HOMEATLAS_COSMOS_ENDPOINT: "https://synthetic.documents.azure.com", HOMEATLAS_COSMOS_KEY: "synthetic-test-key",
  HOMEATLAS_APP_URL: "https://homeatlas.example.test",
  HOMEATLAS_BLOB_ENDPOINT: "https://synthetic.blob.core.windows.net", HOMEATLAS_BLOB_CONTAINER: "photos",
};
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=", "base64");
const envKeys = [...Object.keys(env), "HOMEATLAS_MEDIA_DIR"];
let previous: Record<string, string | undefined>, directory: string, store: CosmosRecords;

class BlobTransport implements IHttpClient {
  blobs = new Map<string, Buffer>();
  requests: WebResource[] = [];
  failure?: { status: number; code: string };
  publicAccess?: string;
  advertisedLength?: number;
  async sendRequest(request: WebResource) {
    this.requests.push(request);
    const url = new URL(request.url), key = decodeURIComponent(url.pathname.slice("/photos/".length));
    const headers = request.headers.clone();
    for (const name of headers.headerNames()) headers.remove(name);
    headers.set("etag", '"synthetic-etag"');
    headers.set("last-modified", new Date().toUTCString());
    const error = (status: number, code: string) => {
      headers.set("x-ms-error-code", code);
      headers.set("content-type", "application/xml");
      return { request, status, headers, bodyAsText: `<Error><Code>${code}</Code><Message>Synthetic service failure</Message></Error>` };
    };
    if (this.failure) return error(this.failure.status, this.failure.code);
    if (url.searchParams.get("restype") === "container") {
      if (this.publicAccess) headers.set("x-ms-blob-public-access", this.publicAccess);
      return { request, status: 200, headers };
    }
    if (request.method === "PUT") {
      expect(request.headers.get("authorization")).toBe("Bearer synthetic-token");
      expect(request.headers.get("if-none-match")).toBe("*");
      expect(request.headers.get("x-ms-blob-type")).toBe("BlockBlob");
      expect(request.headers.get("x-ms-blob-content-type")).toMatch(/^image\/(png|jpeg|webp)$/);
      expect(request.headers.get("x-ms-blob-content-md5")).toBeTruthy();
      if (this.blobs.has(key)) return error(412, "ConditionNotMet");
      if (!(request.body instanceof Uint8Array)) throw new Error("Expected a bounded byte-buffer upload.");
      this.blobs.set(key, Buffer.from(request.body));
      return { request, status: 201, headers };
    }
    const bytes = this.blobs.get(key);
    if (!bytes) return error(404, "BlobNotFound");
    if (request.method === "DELETE") {
      expect(request.headers.get("x-ms-delete-snapshots")).toBe("include");
      this.blobs.delete(key);
      return { request, status: 202, headers };
    }
    if (request.method !== "GET") throw new Error(`Unexpected synthetic Blob method: ${request.method}`);
    headers.set("content-length", this.advertisedLength ?? bytes.byteLength);
    headers.set("content-type", key.endsWith(".jpg") ? "image/jpeg" : "image/png");
    return { request, status: 200, headers, readableStreamBody: Readable.from([bytes]) };
  }
}
let transport: BlobTransport;
beforeEach(async () => {
  previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  directory = await mkdtemp(join(tmpdir(), "homeatlas-blob-test-"));
  process.env.HOMEATLAS_MEDIA_DIR = join(directory, "media");
  delete globals.homeAtlasRuntimeConfig;
  transport = new BlobTransport();
  globals.homeAtlasBlobContainer = new BlobServiceClient(env.HOMEATLAS_BLOB_ENDPOINT, newPipeline({
    getToken: async () => ({ token: "synthetic-token", expiresOnTimestamp: Date.now() + 60000 }),
  }, { httpClient: transport, retryOptions: { maxTries: 1 } })).getContainerClient("photos");
  store = new CosmosRecords(new TestCosmosContainer());
  globals.homeAtlasRecords = Promise.resolve(store);
  jar.clear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  delete globals.homeAtlasRuntimeConfig;
  delete globals.homeAtlasBlobContainer;
  delete globals.homeAtlasRecords;
  for (const key of envKeys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  await rm(directory, { recursive: true, force: true });
});
async function user() {
  const id = randomUUID();
  await store.insert("users", { id, name: "Blob owner", email: `${id}@example.test`, password: "test-only", role: "user" });
  return id;
}

describe("startup-selectable AKS and Blob storage", () => {
  it("defaults to files, caches the selected mode, and fails closed on unsafe AKS settings", () => {
    expect(parseRuntimeConfig({})).toEqual({ mode: "local" });
    expect(parseRuntimeConfig(env)).toMatchObject({ mode: "aks", blobContainer: "photos" });
    for (const override of [
      { HOMEATLAS_RUNTIME: "unknown" }, { HOMEATLAS_STORAGE_PROVIDER: "sqlite" },
      { HOMEATLAS_COSMOS_KEY: "" }, { HOMEATLAS_APP_URL: "http://homeatlas.example.test" },
      { HOMEATLAS_APP_URL: "https://homeatlas.example.test/path" }, { HOMEATLAS_BLOB_ENDPOINT: "" },
      { HOMEATLAS_BLOB_ENDPOINT: "http://host" }, { HOMEATLAS_BLOB_ENDPOINT: "https://host/container" },
      { HOMEATLAS_BLOB_ENDPOINT: "https://host/?sig=secret" }, { HOMEATLAS_BLOB_ENDPOINT: "https://user:secret@host" },
      { HOMEATLAS_BLOB_CONTAINER: "ab" }, { HOMEATLAS_BLOB_CONTAINER: "bad--name" }, { HOMEATLAS_BLOB_CONTAINER: "Photos" },
    ]) expect(() => parseRuntimeConfig({ ...env, ...override })).toThrow();
    const cached = runtimeConfig();
    process.env.HOMEATLAS_RUNTIME = "local";
    expect(runtimeConfig()).toBe(cached);
    process.env.HOMEATLAS_RUNTIME = "unknown";
    delete globals.homeAtlasRuntimeConfig;
    expect(() => startupConfig("phase-production-server")).toThrow("HOMEATLAS_RUNTIME");
    expect(startupConfig("phase-production-build").output).toBe("standalone");
  });
  it("uploads, copies and deletes through unchanged photo URLs with independent object ownership", async () => {
    const owner = await user(), target = await user(), id = randomUUID();
    expect(await storeImage(store, owner, "image/png", image, id)).toBe(`/api/media/${id}`);
    const path = imageFilePath(owner, id, "image/png");
    expect(transport.blobs.get(path)).toEqual(image);
    await expect(readFile(absoluteImagePath(path))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readStoredImage(id)).bytes).toEqual(image);
    const copy = await copyOwnedImage(id, owner, target);
    await store.deleteUser(owner);
    expect(transport.blobs.has(path)).toBe(false);
    expect((await readStoredImage(copy.slice("/api/media/".length))).bytes).toEqual(image);
    await expect(readStoredImage(id)).rejects.toThrow("Photo not found");
  });
  it("uses create-only writes across retries and concurrent pods without overwriting conflicting bytes", async () => {
    const path = imageFilePath(randomUUID(), randomUUID(), "image/png");
    await Promise.all([writeImageFile(path, image), writeImageFile(path, image)]);
    await expect(writeImageFile(path, image)).resolves.toBeUndefined();
    await expect(writeImageFile(path, Buffer.from("different source"))).rejects.toThrow("differs");
    expect(transport.blobs.get(path)).toEqual(image);
  });
  it("bounds downloads, verifies metadata sizes, and rejects traversal before any Blob operation", async () => {
    const path = imageFilePath(randomUUID(), randomUUID(), "image/png");
    await writeImageFile(path, image);
    await expect(readImageFile(path, image.byteLength + 1)).rejects.toThrow("metadata");
    transport.advertisedLength = maxImageBytes + 1;
    await expect(readImageFile(path)).rejects.toThrow("supported image size");
    for (const path of ["../outside.png", "samples/../outside.png", "samples\\outside.png", "/outside.png", "samples//outside.png"]) {
      const requests = transport.requests.length;
      await expect(writeImageFile(path, image)).rejects.toThrow("outside");
      await expect(removeImageFiles([path])).rejects.toThrow("outside");
      expect(transport.requests.length).toBe(requests);
    }
  });
  it("treats only missing objects as absent, never missing containers, permissions or service errors", async () => {
    expect(await readOptionalImageFile("samples/missing.jpg")).toBeUndefined();
    await expect(removeImageFiles(["samples/missing.jpg"])).resolves.toBeUndefined();
    for (const failure of [{ status: 404, code: "ContainerNotFound" }, { status: 403, code: "AuthorizationPermissionMismatch" }, { status: 503, code: "ServerBusy" }]) {
      transport.failure = failure;
      await expect(readOptionalImageFile("samples/missing.jpg")).rejects.toThrow();
      await expect(writeImageFile("samples/new.png", image)).rejects.toThrow();
      await expect(removeImageFiles(["samples/missing.jpg"])).rejects.toThrow();
    }
  });
  it("serves samples and authenticated multipart uploads behind trusted HTTPS ingress without trusting Host", async () => {
    const owner = await user();
    await store.insert("sessions", { token: tokenHash("synthetic-session"), user_id: owner, expires: Date.now() + 60000 });
    jar.set("homeatlas_session", "synthetic-session");
    const upload = async (origin: string) => {
      const form = new FormData();
      form.set("file", new File([image], "photo.png", { type: "image/png" }));
      return api(new NextRequest("http://pod.internal/api/media", { method: "POST", headers: { origin, host: "untrusted-host" }, body: form }),
        { params: Promise.resolve({ path: ["media"] }) });
    };
    expect((await upload("https://untrusted-host")).status).toBe(403);
    const response = await upload(env.HOMEATLAS_APP_URL);
    expect(response.status).toBe(201);
    const { url } = await response.json();
    const photo = await api(new NextRequest(`http://pod.internal${url}`), { params: Promise.resolve({ path: url.slice(5).split("/") }) });
    expect(photo.status).toBe(200);
    expect(Buffer.from(await photo.arrayBuffer())).toEqual(image);
    const sample = samplePhotoSources.keys().next().value!;
    const filename = sample.split("/").at(-1)!;
    transport.blobs.set(`samples/${filename}`, image);
    const result = await api(new NextRequest(`http://pod.internal${sample}`), { params: Promise.resolve({ path: ["sample-media", filename] }) });
    expect(result.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await result.arrayBuffer())).toEqual(image);
  });
  it("imports existing SQLite photo files into Cosmos plus Blob without modifying their source", async () => {
    process.env.HOMEATLAS_RUNTIME = "local";
    const source = new Database(createDriver({ provider: "sqlite", filename: join(directory, "source.sqlite") }),
      (connection, dialect) => initializeDatabase(connection, dialect, false));
    const owner = randomUUID(), id = randomUUID();
    try {
      await source.prepare("INSERT INTO users(id,name,email,password) VALUES (?, 'Source owner', ?, 'test-only')").run(owner, `${owner}@example.test`);
      await storeImage(source, owner, "image/png", image, id);
    } finally { await source.close(); }
    process.env.HOMEATLAS_RUNTIME = "aks";
    delete globals.homeAtlasRuntimeConfig;
    const counts = await migrateSQLiteToCosmos(join(directory, "source.sqlite"), store, process.env.HOMEATLAS_MEDIA_DIR);
    expect(counts.media_files).toBe(1);
    expect((await readStoredImage(id)).bytes).toEqual(image);
    expect(await readFile(absoluteImagePath(imageFilePath(owner, id, "image/png")))).toEqual(image);
  });
  it("copies a local photo tree without database changes and safely resumes or rejects conflicting objects", async () => {
    const path = imageFilePath(randomUUID(), randomUUID(), "image/png");
    process.env.HOMEATLAS_RUNTIME = "local";
    await writeImageFile(path, image);
    await writeImageFile("samples/import-test.png", image);
    process.env.HOMEATLAS_RUNTIME = "aks";
    delete globals.homeAtlasRuntimeConfig;
    expect(await importLocalPhotos(process.env.HOMEATLAS_MEDIA_DIR!)).toBe(2);
    expect(await importLocalPhotos(process.env.HOMEATLAS_MEDIA_DIR!)).toBe(2);
    expect(await store.all("media_files")).toEqual([]);
    expect(await readFile(absoluteImagePath(path))).toEqual(image);
    const changed = Buffer.from(image);
    changed[changed.length - 1] ^= 1;
    await writeFile(absoluteImagePath(path), changed);
    await expect(importLocalPhotos(process.env.HOMEATLAS_MEDIA_DIR!)).rejects.toThrow("differs");
    expect(transport.blobs.get(path)).toEqual(image);
  });
  it("resumes interrupted Cosmos account deletion after a Blob outage without affecting another owner", async () => {
    const owner = await user(), other = await user(), id = randomUUID(), otherId = randomUUID();
    await storeImage(store, owner, "image/png", image, id);
    await storeImage(store, other, "image/png", image, otherId);
    transport.failure = { status: 503, code: "ServerBusy" };
    await expect(store.deleteUser(owner)).rejects.toThrow();
    expect(await store.get("users", { id: owner })).toBeUndefined();
    transport.failure = undefined;
    await store.resumeDeletions();
    expect(transport.blobs.has(imageFilePath(owner, id, "image/png"))).toBe(false);
    expect((await readStoredImage(otherId)).bytes).toEqual(image);
  });
  it("keeps liveness independent of backend outages while readiness rejects inaccessible or public Blob containers", async () => {
    expect((await ready()).status).toBe(200);
    transport.publicAccess = "blob";
    await expect(checkMediaStorage()).rejects.toThrow("private");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await ready()).status).toBe(503);
    transport.publicAccess = undefined;
    transport.failure = { status: 403, code: "AuthorizationPermissionMismatch" };
    expect((await ready()).status).toBe(503);
    expect(live().status).toBe(200);
    expect(log).toHaveBeenCalled();
  });
});
