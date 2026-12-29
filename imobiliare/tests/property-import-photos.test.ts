import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Database } from "../src/lib/database";
import type { Records } from "../src/lib/records";
import { records } from "../src/lib/persistence";
import { readStoredImage, requireOwnedImages } from "../src/lib/media";
import { importRemotePhotos } from "../src/lib/property-import-photos";

const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAGklEQVR4nGN8VqHBQApgIkk1w6gG4sBwCFYAm4MBnpzLyYkAAAAASUVORK5CYII=", "base64");
const globals = globalThis as typeof globalThis & { homeAtlasDb?: Database; homeAtlasRecords?: Promise<Records> };
const priorDb = process.env.HOMEATLAS_DB, priorMedia = process.env.HOMEATLAS_MEDIA_DIR;
let directory: string;
const userId = randomUUID();
beforeAll(async () => {
  directory = await mkdtemp(join(process.cwd(), "data", "import-photos-test-"));
  process.env.HOMEATLAS_DB = join(directory, "test.sqlite");
  process.env.HOMEATLAS_MEDIA_DIR = join(directory, "media");
  await (await records()).insert("users", { id: userId, name: "Import owner", email: `${userId}@example.test`, password: "test-only", role: "admin" });
});
afterAll(async () => {
  await globals.homeAtlasDb?.close();
  delete globals.homeAtlasDb; delete globals.homeAtlasRecords;
  if (priorDb === undefined) delete process.env.HOMEATLAS_DB; else process.env.HOMEATLAS_DB = priorDb;
  if (priorMedia === undefined) delete process.env.HOMEATLAS_MEDIA_DIR; else process.env.HOMEATLAS_MEDIA_DIR = priorMedia;
  await rm(directory, { recursive: true, force: true });
});
it("downloads and transforms every source photo, storing only owned PNGs", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(image, { headers: { "content-type": "image/png" } }));
  const urls = ["https://i.roamcdn.net/prop/imo/test/one.png", "https://i.roamcdn.net/prop/imo/test/two.png"];
  const imported = await importRemotePhotos(userId, urls, fetcher);
  expect(fetcher.mock.calls.map(call => call[0])).toEqual(urls);
  expect(imported).toHaveLength(2);
  await expect(requireOwnedImages(imported, userId)).resolves.toBeUndefined();
  for (const url of imported) {
    const stored = await readStoredImage(url.slice("/api/media/".length));
    expect(stored.contentType).toBe("image/png");
    expect(stored.bytes.equals(image)).toBe(false);
    expect(stored.bytes[25]).toBe(6);
  }
  const rows = await (await records()).all("media_files", { where: { owner_id: userId } });
  expect(rows).toHaveLength(2);
  expect(rows.every(row => row.content_type === "image/png")).toBe(true);
}, 30000);
it("stores no partial or original photos when a later download fails", async () => {
  const store = await records();
  const prior = await store.all("media_files", { where: { owner_id: userId } });
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(image, { headers: { "content-type": "image/png" } }))
    .mockResolvedValueOnce(new Response("blocked", { status: 403 }));
  await expect(importRemotePhotos(userId, ["https://i.roamcdn.net/prop/imo/test/one.png", "https://i.roamcdn.net/prop/imo/test/two.png"], fetcher)).rejects.toThrow("HTTP 403");
  expect(await store.all("media_files", { where: { owner_id: userId } })).toEqual(prior);
});
it("rejects HTML disguised as an image instead of publishing a broken photo", async () => {
  const store = await records();
  const prior = await store.all("media_files", { where: { owner_id: userId } });
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("<html>challenge</html>", { headers: { "content-type": "image/jpeg" } }));
  await expect(importRemotePhotos(userId, ["https://i.roamcdn.net/prop/imo/test/one.jpg"], fetcher)).rejects.toThrow("JPG, PNG or WebP");
  expect(await store.all("media_files", { where: { owner_id: userId } })).toEqual(prior);
});
it("downloads at most three photos concurrently and keeps their source order", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
    await gate;
    return new Response(image, { headers: { "content-type": "image/png" } });
  });
  const urls = Array.from({ length: 5 }, (_, i) => `https://i.roamcdn.net/prop/imo/test/${i}.png`);
  const work = importRemotePhotos(userId, urls, fetcher);
  try { await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3)); }
  finally { release(); }
  expect(await work).toHaveLength(5);
  expect(fetcher.mock.calls.map(call => call[0])).toEqual(urls);
}, 30000);
it("permits imports above the ordinary 100 MB quota but enforces the 100 GB allowance", async () => {
  const store = await records(), id = randomUUID();
  await store.insert("media_files", { id, owner_id: userId, content_type: "image/png",
    file_path: `${userId}/${id}.png`, byte_size: 101 * 1024 * 1024, created_at: new Date().toISOString() });
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(image, { headers: { "content-type": "image/png" } }));
  const urls = ["https://i.roamcdn.net/prop/imo/test/quota.png"];
  try {
    expect(await importRemotePhotos(userId, urls, fetcher)).toHaveLength(1);
    await store.update("media_files", { id }, { byte_size: 100 * 1024 * 1024 * 1024 });
    await expect(importRemotePhotos(userId, urls, fetcher)).rejects.toThrow("100 GB");
  } finally { await store.remove("media_files", { id }); }
}, 30000);
