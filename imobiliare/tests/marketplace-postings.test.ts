import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/lib/database";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { profileSchema } from "../src/lib/profile";
import { listingInputSchema, listingPayload, propertyIdSchema } from "../src/lib/property-schema";
import { defaultTerms } from "../src/lib/property-model";
import { assignSampleProperties, ownedListing, ownedListings, publicInventory, publicListing } from "../src/lib/property-store";
import { listings as sampleListings, romanianListings } from "../src/lib/listings";
import { copyOwnedImage, imageContentType, readStoredImage, requireOwnedImages, storeImage } from "../src/lib/media";
import { absoluteImagePath, imageFilePath, readImageFile, removeImageFiles } from "../src/lib/media-files";
import { readFile, writeFile } from "node:fs/promises";
import { initializeDatabase } from "../src/lib/db";
import { createDriver, Database as FileDatabase } from "../src/lib/database";
import { DatabaseSync } from "node:sqlite";
import { conversationDetail, listConversations, readConversation, sendMessage, startConversation } from "../src/lib/messaging";

const globals = globalThis as typeof globalThis & { homeAtlasDb?: Database };
const priorDb = process.env.HOMEATLAS_DB;
const priorMedia = process.env.HOMEATLAS_MEDIA_DIR;
let directory: string;
let path: string;
const owner = randomUUID(), buyer = randomUUID(), outsider = randomUUID(), photo = randomUUID();
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=", "base64");
const input = {
  schemaVersion: 2, market: "us", mode: "buy", price: 600000, address: "100 Test Garden Lane", neighborhood: "Test Park", city: "Austin, TX",
  zip: "78704", type: "House", lat: 30.25, lng: -97.75,
  photos: [`/api/media/${photo}`], description: "A test home with space for a new beginning.",
  highlights: ["Private garden"], details: { bedrooms: 3, bathrooms: 2.5, usableAreaSqm: 167.225472, plotAreaSqm: 809.37128448, yearBuilt: 2020, parkingSpaces: 2 },
  terms: defaultTerms("us"),
};
beforeAll(async () => {
  mkdirSync("data", { recursive: true });
  directory = mkdtempSync(join(process.cwd(), "data", "postings-"));
  path = join(directory, "test.sqlite");
  process.env.HOMEATLAS_DB = path;
  process.env.HOMEATLAS_MEDIA_DIR = join(directory, "media");
  const connection = db();
  for (const [id, name] of [[owner, "Owner"], [buyer, "Buyer"], [outsider, "Unrelated person"]]) {
    (await connection.prepare("INSERT INTO users (id,name,email,password,role,phone,profile_details) VALUES (?, ?, ?, 'test-only','user','private-phone',?)")
      .run(id, name, `${id}@example.test`, JSON.stringify({ budgetMax: 700000, avatarUrl: id === owner ? `/api/media/${photo}` : "" })));
  }
  await storeImage(connection, owner, "image/png", image, photo);
});
afterAll(async () => {
  (await globals.homeAtlasDb?.close()); delete globals.homeAtlasDb;
  if (priorDb === undefined) delete process.env.HOMEATLAS_DB;
  else process.env.HOMEATLAS_DB = priorDb;
  if (priorMedia === undefined) delete process.env.HOMEATLAS_MEDIA_DIR;
  else process.env.HOMEATLAS_MEDIA_DIR = priorMedia;
  rmSync(directory, { recursive: true });
});
async function property() {
  const id = randomUUID();
  (await db().prepare("INSERT INTO property_listings VALUES (?, ?, ?, 'active', ?, ?)")
    .run(id, owner, JSON.stringify(listingInputSchema.parse(input)), new Date().toISOString(), new Date().toISOString()));
  return id;
}
const audit = () => {};
describe("profiles and owner property persistence", () => {
  it("isolates public markets while preserving owned US and Romanian postings", async () => {
    const previous = process.env.HOMEATLAS_MARKET;
    const us = await property();
    const ro = randomUUID();
    await db().prepare("INSERT INTO property_listings VALUES (?, ?, ?, 'active', ?, ?)")
      .run(ro, owner, JSON.stringify(listingInputSchema.parse(listingPayload(romanianListings[2]))), new Date().toISOString(), new Date().toISOString());
    try {
      process.env.HOMEATLAS_MARKET = "ro";
      const romanian = await publicInventory();
      expect(romanian.some(l => l.id === us)).toBe(false);
      expect(romanian.some(l => l.id === ro && l.type === "Land")).toBe(true);
      expect(romanian.every(l => l.market === "ro")).toBe(true);
      expect((await ownedListings(owner)).map(l => l.id)).toEqual(expect.arrayContaining([us, ro]));
      process.env.HOMEATLAS_MARKET = "us";
      const american = await publicInventory();
      expect(american.some(l => l.id === us)).toBe(true);
      expect(american.some(l => l.id === ro)).toBe(false);
      expect(await ownedListing(ro, owner)).toMatchObject({ details: { areaSqm: 650 } });
    } finally {
      await db().prepare("DELETE FROM property_listings WHERE id = ?").run(ro);
      if (previous === undefined) delete process.env.HOMEATLAS_MARKET;
      else process.env.HOMEATLAS_MARKET = previous;
    }
  });
  it("validates optional profile details without accepting inverted budgets or unsafe image/website URLs", () => {
    expect(profileSchema.parse({ name: "Old account" })).toMatchObject({ avatarUrl: "", budgetMin: null, lookingFor: "exploring", company: "" });
    expect(profileSchema.safeParse({ name: "Buyer", budgetMin: 500, budgetMax: 200 }).success).toBe(false);
    expect(profileSchema.safeParse({ name: "Buyer", website: "javascript:alert(1)" }).success).toBe(false);
    expect(profileSchema.safeParse({ name: "Buyer", avatarUrl: "https://example.test/track.png" }).success).toBe(false);
    expect(listingInputSchema.safeParse({ ...input, lat: 91 }).success).toBe(false);
    expect(listingInputSchema.safeParse({ ...input, photos: [] }).success).toBe(false);
    expect(listingInputSchema.safeParse({ ...input, ownerId: outsider }).success).toBe(false);
    expect(listingInputSchema.safeParse({ ...input, mode: "rent", price: 2500 }).success).toBe(true);
  });
  it("checks photo ownership and only publishes a safe subset of the owner's profile", async () => {
    expect(imageContentType(image)).toBe("image/png");
    expect(imageContentType(Buffer.from("<svg onload='alert(1)'></svg>"))).toBeNull();
    await expect(requireOwnedImages([`/api/media/${photo}`], owner)).resolves.toBeUndefined();
    await expect(requireOwnedImages([`/api/media/${photo}`], outsider)).rejects.toThrow("uploaded by this account");
    const id = (await property());
    const listing = (await publicListing(id));
    expect(listing?.owner?.id).toBe(owner);
    for (const privateKey of ["email", "phone", "budgetMax", "moveDate", "preferredAreas"]) expect(listing?.owner).not.toHaveProperty(privateKey);
    expect((await ownedListing(id, outsider))).toBeUndefined();
    (await db().prepare("UPDATE property_listings SET status = 'withdrawn' WHERE id = ?").run(id));
    expect((await publicListing(id))).toBeUndefined();
    expect((await ownedListing(id, owner))?.status).toBe("withdrawn");
  });
  it("stores only photo metadata, serves identical bytes and makes independent copies for fictional profiles", async () => {
    const original = await db().prepare("SELECT * FROM media_files WHERE id = ?").get(photo);
    expect(original).not.toHaveProperty("bytes");
    expect(original?.file_path).toBe(`${owner}/${photo.slice(0, 2)}/${photo}.png`);
    expect(await readFile(absoluteImagePath(String(original?.file_path)))).toEqual(image);
    expect((await readStoredImage(photo)).bytes).toEqual(image);
    await expect(copyOwnedImage(photo, outsider, buyer)).rejects.toThrow("uploaded by this account");
    const copyUrl = await copyOwnedImage(photo, owner, buyer);
    const copyId = copyUrl.slice("/api/media/".length);
    const copy = await db().prepare("SELECT * FROM media_files WHERE id = ?").get(copyId);
    expect(copy?.file_path).toBe(`${buyer}/${copyId.slice(0, 2)}/${copyId}.png`);
    expect((await readStoredImage(copyId)).bytes).toEqual(image);
    await db().prepare("DELETE FROM media_files WHERE id = ?").run(copyId);
    await removeImageFiles([String(copy?.file_path)]);
    await expect(readFile(absoluteImagePath(String(copy?.file_path)))).rejects.toThrow();
    expect((await readStoredImage(photo)).bytes).toEqual(image);
    await expect(readStoredImage(copyId)).rejects.toThrow("Photo not found.");
    expect(() => absoluteImagePath("../outside.png")).toThrow("outside");
    expect(() => imageFilePath("../owner", photo, "image/png")).toThrow();
    await expect(readImageFile(String(original?.file_path), image.byteLength + 1)).rejects.toThrow("size");
  });
  it("exports legacy SQLite blobs safely, rejects conflicting files, and retries without changing photo URLs", async () => {
    const legacyPath = join(directory, "legacy-photos.sqlite");
    const id = randomUUID();
    const relative = imageFilePath(owner, id, "image/png");
    const initial = new FileDatabase(createDriver({ provider: "sqlite", filename: legacyPath }),
      (connection, dialect) => initializeDatabase(connection, dialect, false));
    await initial.prepare("INSERT INTO users (id,name,email,password) VALUES (?, 'Legacy owner', ?, 'test')").run(owner, `${owner}@example.test`);
    await initial.close();
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec("CREATE TABLE media (id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,content_type TEXT NOT NULL,bytes BLOB NOT NULL,created_at TEXT NOT NULL)");
    legacy.prepare("INSERT INTO media VALUES (?, ?, 'image/png', ?, ?)").run(id, owner, image, new Date().toISOString());
    legacy.close();
    // A conflicting file must not cause the database bytes to be discarded.
    const { mkdir } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(absoluteImagePath(relative)), { recursive: true });
    await writeFile(absoluteImagePath(relative), Buffer.from("conflict"));
    const rejected = new FileDatabase(createDriver({ provider: "sqlite", filename: legacyPath }),
      (connection, dialect) => initializeDatabase(connection, dialect, false));
    await expect(rejected.prepare("SELECT 1").get()).rejects.toThrow("differs");
    await rejected.close().catch(() => undefined);
    const check = new DatabaseSync(legacyPath, { readOnly: true });
    try { expect(Buffer.from(check.prepare("SELECT bytes FROM media WHERE id = ?").get(id)?.bytes as Uint8Array)).toEqual(image); }
    finally { check.close(); }
    await removeImageFiles([relative]);
    const migrated = new FileDatabase(createDriver({ provider: "sqlite", filename: legacyPath }),
      (connection, dialect) => initializeDatabase(connection, dialect, false));
    try {
      expect(await migrated.prepare("SELECT id,file_path,byte_size FROM media_files").all()).toEqual([{ id, file_path: relative, byte_size: image.byteLength }]);
      expect(await migrated.prepare("SELECT name FROM sqlite_master WHERE name = 'media'").get()).toBeUndefined();
      expect(await readFile(absoluteImagePath(relative))).toEqual(image);
    } finally { await migrated.close(); }
  });
});
describe("private conversations", () => {
  it("deduplicates retries, isolates participants, and records read positions", async () => {
    const listingId = (await property());
    const first = { message: "Is the property available?", clientId: randomUUID() };
    const { id } = (await startConversation(buyer, listingId, first, audit));
    expect((await startConversation(buyer, listingId, first, audit))).toEqual({ id });
    expect((await conversationDetail(id, owner)).messages).toHaveLength(1);
    expect((await listConversations(owner, 0)).conversations.find(c => c.id === id)?.unread).toBe(1);
    expect((await listConversations(buyer, 0)).conversations.find(c => c.id === id)?.unread).toBe(0);
    await expect(startConversation(owner, listingId, { ...first, clientId: randomUUID() }, audit)).rejects.toThrow("yourself");
    await expect(sendMessage(id, outsider, { message: "Intrusion", clientId: randomUUID() }, audit)).rejects.toThrow("not found");
    await expect(conversationDetail(id, outsider)).rejects.toThrow("not found");
    await expect(readConversation(id, outsider, 1)).rejects.toThrow("not found");
    await expect(sendMessage(id, buyer, { ...first, message: "Different retry" }, audit)).rejects.toThrow("different details");
    const firstId = (await conversationDetail(id, owner)).messages[0].id;
    await expect(readConversation(id, owner, firstId + 9999)).rejects.toThrow("does not belong");
    (await readConversation(id, owner, firstId));
    expect((await listConversations(owner, 0)).conversations.find(c => c.id === id)?.unread).toBe(0);
    (await db().prepare("UPDATE property_listings SET status = 'withdrawn' WHERE id = ?").run(listingId));
    (await sendMessage(id, owner, { message: "The posting is now withdrawn.", clientId: randomUUID() }, audit));
    expect((await conversationDetail(id, buyer)).messages).toHaveLength(2);
    await expect(startConversation(outsider, listingId, { message: "New conversation", clientId: randomUUID() }, audit)).rejects.toThrow("active community");
  });

  it("assigns sample properties without changing IDs, losing edits or resurrecting withdrawn/deleted properties", async () => {
    const sampleOwner = randomUUID();
    (await db().prepare("INSERT INTO users (id,name,email,password,role) VALUES (?, 'Sample owner', ?, 'test-only', 'user')")
      .run(sampleOwner, `${sampleOwner}@example.test`));
    const first = sampleListings[0];
    (await db().prepare("INSERT INTO favorites VALUES (?, ?)").run(buyer, first.id));
    expect((await assignSampleProperties(sampleOwner, audit))).toEqual({ assigned: sampleListings.length, total: sampleListings.length });
    expect((await ownedListings(sampleOwner))).toHaveLength(sampleListings.length);
    expect((await publicInventory()).filter(listing => listing.id === first.id)).toHaveLength(1);
    expect((await publicListing(first.id))).toMatchObject({ isSample: true, owner: { id: sampleOwner }, photos: first.photos });
    expect(propertyIdSchema.parse(first.id)).toBe(first.id);
    expect((await ownedListing(first.id, outsider))).toBeUndefined();
    await expect(requireOwnedImages(first.photos, sampleOwner, first.photos)).resolves.toBeUndefined();
    await expect(requireOwnedImages(first.photos, outsider)).rejects.toThrow("uploaded by this account");
    expect(listingInputSchema.safeParse({ ...input, photos: ["https://example.test/untrusted.jpg"] }).success).toBe(false);
    const edited = { ...listingInputSchema.parse(listingPayload(first)), price: first.price + 1000 };
    (await db().prepare("UPDATE property_listings SET payload = ?, status = 'withdrawn' WHERE id = ?")
      .run(JSON.stringify(edited), first.id));
    expect((await publicListing(first.id))).toBeUndefined();
    expect((await publicInventory()).some(listing => listing.id === first.id)).toBe(false);
    expect((await assignSampleProperties(sampleOwner, audit)).assigned).toBe(0);
    expect((await ownedListing(first.id, sampleOwner))).toMatchObject({ price: edited.price, status: "withdrawn" });
    await expect(assignSampleProperties(outsider, audit)).rejects.toThrow("another account");
    expect((await db().prepare("SELECT listing_id FROM favorites WHERE user_id = ? AND listing_id = ?").get(buyer, first.id))).toBeDefined();
    (await db().prepare("DELETE FROM users WHERE id = ?").run(sampleOwner));
    expect((await publicInventory()).some(listing => sampleListings.some(sample => sample.id === listing.id))).toBe(false);
    expect((await publicListing(first.id))).toBeUndefined();
  });
  it("paginates history without dropping messages and deletes property conversations together", async () => {
    const listingId = (await property());
    const { id } = (await startConversation(buyer, listingId, { message: "Message 0", clientId: randomUUID() }, audit));
    for (let i = 1; i < 55; i++) (await sendMessage(id, i % 2 === 0 ? buyer : owner, { message: `Message ${i}`, clientId: randomUUID() }, audit));
    const newest = (await conversationDetail(id, buyer));
    expect(newest.messages).toHaveLength(50);
    expect(newest.hasOlder).toBe(true);
    const older = (await conversationDetail(id, buyer, newest.messages[0].id));
    expect(older.messages).toHaveLength(5);
    expect(older.hasOlder).toBe(false);
    expect(new Set([...older.messages, ...newest.messages].map(m => m.id)).size).toBe(55);
    (await db().prepare("DELETE FROM property_listings WHERE id = ?").run(listingId));
    expect((await db().prepare("SELECT COUNT(*) AS count FROM messages WHERE conversation_id = ?").get(id))?.count).toBe(0);
    await expect(conversationDetail(id, buyer)).rejects.toThrow("not found");
  });
});
