import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { chromium, type Browser } from "playwright";
import { Database, createDriver } from "../src/lib/database";
import { initializeDatabase } from "../src/lib/db";
import { SqlRecords, type Records } from "../src/lib/records";
import { ImportBrowserSessions } from "../src/lib/property-import-sessions";
import { PropertyImportRuns } from "../src/lib/property-import-runs";
import { importSource, parseImportHtml } from "../src/lib/property-import-source";
import { parseImportSearch } from "../src/lib/property-import-search";
import { imobiliareImportProvider, storiaImportProvider } from "../src/lib/property-import-provider";
import { storiaImportPhotoUrl, storiaImportSource } from "../src/lib/property-import-storia";
import { storiaListing, storiaPhoto, storiaProperty, storiaResults, storiaSearch } from "./fixtures/storia-import";
import { listingInputSchema, storedListingPayload } from "../src/lib/property-schema";
import { storiaImportBatchSize } from "../src/lib/property-import-types";

const search = "https://www.imobiliare.ro/vanzare-case-vile/voluntari?pret_max=500000";
const listing = (id: number) => `https://www.imobiliare.ro/oferta/casa-de-vanzare-voluntari-${90000000 + id}`;
const image = "https://i.roamcdn.net/prop/imo/test/photo.png";
const globals = globalThis as typeof globalThis & { homeAtlasRecords?: Promise<Records> };
const fixtures: { browser: Browser; database: Database; runs: PropertyImportRuns; id?: string }[] = [];
function results(urls: string[], next?: string) {
  return `<html><head><title>Search results</title><link rel="canonical" href="${search.split("?")[0]}"></head>
    <body><main>${urls.map(url => `<a href="${url}">Property</a>`).join("")}${next ? `<a rel="next" href="${next.replaceAll("&", "&amp;")}">Next</a>` : ""}</main></body></html>`;
}
function property(url: string, complete = true) {
  return `<html><head><title>House</title><link rel="canonical" href="${url}">
    <script type="application/ld+json">${JSON.stringify({
      "@type": "RealEstateListing", url, offers: { price: 250000, priceCurrency: "EUR" },
      mainEntity: { "@type": "House", numberOfRooms: 4, numberOfBathroomsTotal: 2,
        floorSize: { value: 120, unitCode: "MTK" }, yearBuilt: 2020, image: [image],
        ...(complete ? { address: { streetAddress: "Strada Testului 12", addressLocality: "Voluntari", postalCode: "077190" }, geo: { latitude: 44.48, longitude: 26.14 } } : {}),
        additionalProperty: [{ name: "Suprafata teren", value: "600 mp" }], description: "Marketing copy must never be copied." },
    })}</script></head><body><h1>House</h1></body></html>`;
}
async function setup(urls = [listing(1)], complete = true, provider = imobiliareImportProvider,
  options: ConstructorParameters<typeof PropertyImportRuns>[5] = {}) {
  const database = new Database(createDriver({ provider: "sqlite", filename: ":memory:" }),
    (connection, dialect) => initializeDatabase(connection, dialect, false));
  const store = new SqlRecords(database);
  globals.homeAtlasRecords = Promise.resolve(store);
  const owner = randomUUID(), token = randomUUID();
  await store.insert("users", { id: owner, name: "Synthetic admin", email: `${owner}@example.test`, password: "unused-test-password", role: "admin" });
  await store.insert("sessions", { token, user_id: owner, expires: Date.now() + 86400000 });
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chromium", headless: true });
  const sessions = new ImportBrowserSessions(async () => browser);
  await sessions.open(token);
  const context = browser.contexts()[0];
  const requests: string[] = [];
  await context.route("**/*", route => {
    const url = route.request().url();
    requests.push(url);
    const html = provider === storiaImportProvider
      ? url.includes("/oferta/") ? storiaProperty(url, complete) : storiaResults(urls)
      : url.includes("/oferta/") ? property(url, complete) : results(urls);
    return route.fulfill({ contentType: "text/html", body: html });
  });
  const page = context.pages()[0];
  await page.goto(provider === storiaImportProvider ? storiaSearch : search);
  const audit = async (action: string, target: string) => {
    await store.insert("audit", { actor: owner, subject: owner, action, target, created_at: new Date().toISOString() });
  };
  const photos = vi.fn(async () => {
    const id = randomUUID();
    await store.insert("media_files", { id, owner_id: owner, content_type: "image/png", file_path: `${owner}/${id}.png`, byte_size: 100, created_at: new Date().toISOString() });
    return [`/api/media/${id}`];
  });
  const runs = new PropertyImportRuns(sessions, 0, photos, undefined, provider, options);
  const fixture = { browser, database, runs, id: undefined as string | undefined };
  fixtures.push(fixture);
  const start = async () => {
    const id = await runs.start(store, owner, token, audit); fixture.id = id;
    await runs.wait(id);
    return id;
  };
  return { ...fixture, store, owner, token, sessions, context, page, requests, photos, audit, start };
}
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    if (fixture.id) await fixture.runs.wait(fixture.id);
    await fixture.browser.close(); await fixture.database.close();
  }
  delete globals.homeAtlasRecords;
  vi.restoreAllMocks();
}, 30000);

describe("search-page parsing", () => {
  it("prefers the public structured result list over unrelated property recommendations", () => {
    const html = results([listing(1), listing(2)]).replace("</head>", `<script type="application/ld+json">${JSON.stringify({
      "@type": "ItemList", itemListElement: [{ "@type": "ListItem", item: { url: listing(1) } }],
    })}</script></head>`);
    expect(parseImportSearch(html, search).listings).toEqual([listing(1)]);
    const scoped = results([listing(1)]).replace("</main>", `<section aria-label="Proprietati recomandate"><a href="${listing(2)}">Recommendation</a></section></main>`);
    expect(parseImportSearch(scoped, search).listings).toEqual([listing(1)]);
  });
  it("uses only result links and follows pagination with the same search filters", () => {
    const next = `${search}&pagina=2`;
    expect(parseImportSearch(results([listing(1), listing(1).replace("casa-de-vanzare", "casa-renamed")], next), search))
      .toEqual({ listings: [listing(1).replace("casa-de-vanzare", "casa-renamed")], nextUrl: next });
    expect(parseImportSearch(results([listing(1)], "https://www.imobiliare.ro/vanzare-case-vile/brasov?pagina=2"), search).nextUrl).toBeUndefined();
    expect(parseImportSearch(results([listing(1)], `${search}&pret_min=100000&pagina=2`), search).nextUrl).toBeUndefined();
    expect(() => parseImportSearch(results([listing(1)]), "https://www.imobiliare.ro/")).toThrow("search-results");
    expect(() => parseImportSearch("<title>Just a moment</title>", search)).toThrow("blocked");
  });
});
describe("automated imports in an offline real browser", { timeout: 60000 }, () => {
  it("automatically publishes missing source facts as null without weakening ordinary posting validation", async () => {
    const url = storiaListing("Unknown");
    const f = await setup([url], false, storiaImportProvider, { autoPublish: true, concurrency: 3, batchSize: storiaImportBatchSize });
    await f.context.route(url, route => route.fulfill({ contentType: "text/html",
      body: storiaProperty(url, false).replace('"numberOfBathroomsTotal":2,', "") }));
    const id = await f.start();
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "completed", published: 1, review: 0, limit: 10000 });
    const row = await f.store.get("property_listings", { id: storiaImportSource(url).listingId });
    const payload = JSON.parse(String(row!.payload));
    expect(storedListingPayload(payload)).toMatchObject({
      address: null, city: null, zip: null, lat: null, lng: null, details: { bathrooms: null },
      imported: { sourceUrl: url, missingFields: expect.arrayContaining(["zip", "details.bathrooms"]) },
    });
    expect(listingInputSchema.safeParse(payload).success).toBe(false);
  });
  it("reserves batch slots before parallel work and repeatedly continues from the saved queue", async () => {
    const urls = Array.from({ length: 7 }, (_, index) => storiaListing(`Batch${index}`));
    const f = await setup(urls, true, storiaImportProvider, { autoPublish: true, concurrency: 3, batchSize: 2 });
    const photo = f.photos.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.photos.mockImplementation(async () => { await gate; return photo(); });
    const started = f.start();
    try {
      await vi.waitFor(() => expect(f.photos).toHaveBeenCalledTimes(2), { timeout: 10000 });
      expect(f.requests).not.toContain(urls[2]);
    } finally { release(); }
    const id = await started;
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ imported: 2, published: 2, limit: 2, status: "completed" });
    for (const limit of [4, 6, 8]) {
      await f.runs.control(f.store, f.owner, f.token, id, "continue", f.audit);
      await f.runs.wait(id);
      expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ imported: Math.min(limit, 7), published: Math.min(limit, 7), limit, status: "completed" });
    }
    expect(f.photos).toHaveBeenCalledTimes(7);
    expect(f.requests.filter(url => urls.includes(url))).toEqual(urls);
    await expect(f.runs.control(f.store, f.owner, f.token, id, "continue", f.audit)).rejects.toThrow("no completed batch");
  });
  it("bounds workers at three, drains them on pause, and publishes their saved drafts when resumed", async () => {
    const urls = Array.from({ length: 4 }, (_, index) => storiaListing(`Pause${index}`));
    const f = await setup(urls, false, storiaImportProvider, { autoPublish: true, concurrency: 3, batchSize: 10000 });
    const photo = f.photos.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.photos.mockImplementation(async () => { await gate; return photo(); });
    const id = await f.runs.start(f.store, f.owner, f.token, f.audit);
    fixtures.at(-1)!.id = id;
    try {
      await vi.waitFor(() => expect(f.photos).toHaveBeenCalledTimes(3), { timeout: 10000 });
      await f.runs.control(f.store, f.owner, f.token, id, "pause", f.audit);
      expect((await f.runs.detail(f.store, f.owner, id)).run.active).toBe(true);
      expect(f.requests).not.toContain(urls[3]);
    } finally { release(); }
    await f.runs.wait(id);
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "paused", review: 3, active: false });
    await f.runs.control(f.store, f.owner, f.token, id, "resume", f.audit);
    await f.runs.wait(id);
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "completed", imported: 4, published: 4, review: 0 });
    expect(f.photos).toHaveBeenCalledTimes(4);
  });
  it("retries saved photo failures on resume without counting the property twice", async () => {
    const url = storiaListing("Retry");
    const f = await setup([url], false, storiaImportProvider, { autoPublish: true, concurrency: 3 });
    const photo = f.photos.getMockImplementation()!;
    f.photos.mockRejectedValueOnce(new Error("quota failure"));
    const id = await f.start();
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "paused", imported: 1, review: 1 });
    f.photos.mockImplementation(photo);
    await f.runs.control(f.store, f.owner, f.token, id, "resume", f.audit);
    await f.runs.wait(id);
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "completed", imported: 1, published: 1, review: 0 });
  });
  it("imports the admin's Storia search across pages, uses transformed-photo publishing, then skips overlapping results", async () => {
    const first = storiaListing("First"), second = storiaListing("Second");
    const f = await setup([first], true, storiaImportProvider);
    const next = `${storiaSearch}&page=2`;
    await f.context.route(storiaSearch, route => route.fulfill({ contentType: "text/html", body: storiaResults([first], next) }));
    await f.context.route(next, route => route.fulfill({ contentType: "text/html", body: storiaResults([first, second]) }));
    await f.page.goto(storiaSearch);
    const id = await f.start();
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({
      status: "completed", searchUrl: storiaSearch, imported: 2, published: 2, duplicates: 1,
    });
    const stored = await f.store.get("property_listings", { id: storiaImportSource(first).listingId });
    expect(JSON.parse(String(stored!.payload))).toMatchObject({ price: 250000, photos: [expect.stringMatching(/^\/api\/media\//)] });
    expect(String(stored!.payload)).toContain(`Source: ${first}`);
    expect(String(stored!.payload)).not.toContain("DO_NOT_COPY");
    expect(f.photos).toHaveBeenCalledWith(f.owner, [storiaPhoto], undefined, storiaImportPhotoUrl);
    const renamed = first.replace("synthetic-property", "renamed");
    await f.context.route(storiaSearch, route => route.fulfill({ contentType: "text/html", body: storiaResults([renamed, second]) }));
    await f.page.goto(storiaSearch);
    const repeated = await f.start();
    expect((await f.runs.detail(f.store, f.owner, repeated)).run).toMatchObject({ status: "completed", imported: 0, duplicates: 2 });
    expect(f.requests.filter(url => url.includes("/oferta/"))).toEqual([first, second]);
    expect(f.photos).toHaveBeenCalledTimes(2);
    expect(await new PropertyImportRuns(f.sessions).list(f.store, f.owner)).toEqual([]);
    await expect(new PropertyImportRuns(f.sessions).detail(f.store, f.owner, id)).rejects.toThrow("not found");
  });
  it("retains missing Storia fields for admin review instead of inventing facts or discarding photos", async () => {
    const f = await setup([storiaListing("Incomplete")], false, storiaImportProvider);
    const id = await f.start();
    const detail = await f.runs.detail(f.store, f.owner, id);
    expect(detail.run).toMatchObject({ status: "completed", imported: 1, published: 0, review: 1 });
    expect(detail.reviews[0].preview.draft).toMatchObject({ price: 250000, photos: [expect.stringMatching(/^\/api\/media\//)] });
    expect(detail.reviews[0].preview.draft?.zip).toBeUndefined();
  });
  it("reports an unavailable Storia hpr result instead of silently omitting it or retrying", async () => {
    const url = storiaListing("Removed").replace("/ro/oferta/", "/hpr/ro/oferta/");
    const f = await setup([url], true, storiaImportProvider);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let attempts = 0;
    await f.context.route(url, route => {
      attempts++;
      return route.fulfill({ status: 410, contentType: "text/html", body: "<title>Listing removed</title>" });
    });
    const id = await f.start();
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "paused", imported: 0, message: expect.stringContaining("HTTP 410") });
    expect(attempts).toBe(1);
    expect(f.photos).not.toHaveBeenCalled();
  });
  it("publishes complete facts with audited transformed photos, then skips a renamed source before downloads", async () => {
    const f = await setup();
    const id = await f.start();
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "completed", imported: 1, published: 1, review: 0 });
    const stored = await f.store.get("property_listings", { id: importSource(listing(1)).listingId });
    expect(stored).toBeDefined();
    const payload = JSON.parse(String(stored!.payload));
    expect(payload.description).toContain("Land area: 600");
    expect(payload.description).toContain(`Source: ${listing(1)}`);
    expect(payload.description).not.toContain("Marketing copy");
    expect(payload.photos).toEqual(expect.arrayContaining([expect.stringMatching(/^\/api\/media\//)]));
    const renamed = listing(1).replace("casa-de-vanzare", "casa-renamed");
    await f.context.route(search, route => route.fulfill({ contentType: "text/html", body: results([renamed]) }));
    await f.page.goto(search);
    const next = await f.start();
    expect((await f.runs.detail(f.store, f.owner, next)).run).toMatchObject({ imported: 0, duplicates: 1, status: "completed" });
    expect(f.requests.filter(url => url.includes("/oferta/"))).toEqual([listing(1)]);
    expect(f.photos).toHaveBeenCalledTimes(1);
    await expect(f.runs.detail(f.store, randomUUID(), id)).rejects.toThrow("not found");
  });
  it("retains incomplete facts durably and never re-downloads their photos on another run", async () => {
    const f = await setup([listing(2)], false);
    const id = await f.start();
    const detail = await f.runs.detail(f.store, f.owner, id);
    expect(detail.run).toMatchObject({ status: "completed", imported: 1, published: 0, review: 1 });
    expect(detail.reviews[0].preview.draft).toMatchObject({ price: 250000, details: { plotAreaSqm: 600 }, photos: [expect.stringMatching(/^\/api\/media\//)] });
    expect(detail.reviews[0].preview.draft).not.toHaveProperty("zip");
    const restarted = new PropertyImportRuns(f.sessions, 0, f.photos);
    expect((await restarted.detail(f.store, f.owner, id)).reviews).toEqual(detail.reviews);
    await f.page.goto(search);
    const second = await restarted.start(f.store, f.owner, f.token, f.audit);
    await restarted.wait(second);
    expect((await restarted.detail(f.store, f.owner, second)).run).toMatchObject({ duplicates: 1, imported: 0 });
    expect(f.photos).toHaveBeenCalledTimes(1);
  });
  it("pauses on the first blocked listing without retry or photo download, and resumes only when explicitly requested", async () => {
    const f = await setup([listing(3)]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await f.context.route("**/oferta/**", route => {
      f.requests.push(route.request().url());
      return route.fulfill({ status: 403, contentType: "text/html", body: "<title>Access denied</title>" });
    });
    const id = await f.start();
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "blocked", imported: 0 });
    expect(f.requests.filter(url => url.includes("/oferta/"))).toEqual([listing(3)]);
    expect(f.photos).not.toHaveBeenCalled();
    expect(await f.store.all("property_import_items")).toEqual([]);
    await f.context.unroute("**/oferta/**");
    await f.page.goto(listing(3));
    await f.runs.control(f.store, f.owner, f.token, id, "resume", f.audit);
    await f.runs.wait(id);
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "completed", published: 1 });
    expect(f.requests.filter(url => url.includes("/oferta/"))).toHaveLength(2);
  });
  it("keeps facts but no originals when photo transformation fails, and does not continue to more listings", async () => {
    const f = await setup([listing(4), listing(5)]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    f.photos.mockRejectedValueOnce(new Error("Photo transformation failed. No original photos were imported."));
    const id = await f.start();
    const detail = await f.runs.detail(f.store, f.owner, id);
    expect(detail.run).toMatchObject({ status: "paused", imported: 1, review: 1 });
    expect(detail.reviews[0].preview.draft?.photos).toEqual([]);
    expect(detail.reviews[0].error).toContain("No original photos");
    expect(f.requests.filter(url => url.includes("/oferta/"))).toEqual([listing(4)]);
    expect(await f.store.all("property_listings")).toEqual([]);
  });
  it("does not expose drafts for review while their photos are still being transformed", async () => {
    const f = await setup([listing(9)]);
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const original = f.photos.getMockImplementation()!;
    f.photos.mockImplementationOnce(async () => { entered(); await pending; return original(); });
    const id = await f.runs.start(f.store, f.owner, f.token, f.audit);
    try {
      await ready;
      expect((await f.runs.detail(f.store, f.owner, id)).reviews).toEqual([]);
      expect(await f.store.get("property_import_items", { id: importSource(listing(9)).listingId })).toMatchObject({ status: "transforming" });
      const competing = new PropertyImportRuns({
        status: async () => ({ id: randomUUID(), expiresAt: Date.now() + 60000, state: "browse", currentUrl: search }),
        automate: f.sessions.automate.bind(f.sessions),
      }, 0, f.photos);
      await expect(competing.start(f.store, f.owner, f.token, f.audit)).rejects.toThrow("Another import worker holds");
      await f.runs.control(f.store, f.owner, f.token, id, "pause", f.audit);
    } finally { release(); await f.runs.wait(id); }
    const paused = await f.runs.detail(f.store, f.owner, id);
    expect(paused.run).toMatchObject({ status: "paused", review: 1, published: 0 });
    expect(paused.reviews[0].preview.draft?.photos).toHaveLength(1);
    await f.runs.control(f.store, f.owner, f.token, id, "resume", f.audit);
    await f.runs.wait(id);
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "completed", review: 1 });
    expect(f.photos).toHaveBeenCalledTimes(1);
  });
  it("keeps listings without source photos for review and continues to the next property", async () => {
    const f = await setup([listing(10), listing(11)], false);
    await f.context.route(listing(10), route => {
      f.requests.push(route.request().url());
      return route.fulfill({ contentType: "text/html", body: property(listing(10), false).replace(JSON.stringify([image]), "[]") });
    });
    const id = await f.start();
    const detail = await f.runs.detail(f.store, f.owner, id);
    expect(detail.run).toMatchObject({ status: "completed", imported: 2, review: 2 });
    expect(detail.reviews[0].preview.draft?.photos).toEqual([]);
    expect(f.photos).toHaveBeenCalledTimes(1);
  });
  it("imports successive public results pages without changing the search filters", async () => {
    const f = await setup([listing(12)]);
    const next = `${search}&pagina=2`;
    await f.context.route(search, route => {
      f.requests.push(route.request().url());
      return route.fulfill({ contentType: "text/html", body: results([listing(12)], next) });
    });
    await f.context.route(next, route => {
      f.requests.push(route.request().url());
      return route.fulfill({ contentType: "text/html", body: results([listing(13)]) });
    });
    await f.page.goto(search);
    f.requests.length = 0;
    const id = await f.start();
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "completed", imported: 2, published: 2 });
    expect(f.requests).toEqual([listing(12), next, listing(13)]);
  });
  it("enforces 500 new properties across resume without counting skipped duplicates", async () => {
    const f = await setup([listing(6), listing(7), listing(8)]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await f.context.route("**/oferta/**", route => route.fulfill({ status: 403, contentType: "text/html", body: "<title>Access denied</title>" }));
    const id = await f.start();
    const now = new Date().toISOString();
    const source = importSource(listing(6)), parsed = parseImportHtml(property(listing(6)), listing(6));
    const review = JSON.stringify({ preview: { ...source, existing: false, draft: parsed.draft, missing: ["Photos"], warnings: [], photoCount: 1 }, description: "Facts previously imported." });
    await f.store.operation(async store => {
      for (let index = 0; index < 499; index++) await store.insert("property_import_items", {
        id: importSource(listing(1000 + index)).listingId, owner_id: f.owner, run_id: id, source_url: listing(1000 + index),
        status: "review", payload: review, created_at: now, updated_at: now,
      });
      await store.insert("property_listings", { id: importSource(listing(6)).listingId, owner_id: f.owner, payload: "{}", status: "withdrawn", created_at: now, updated_at: now });
    });
    await f.context.unroute("**/oferta/**");
    await f.page.goto(search);
    await f.runs.control(f.store, f.owner, f.token, id, "resume", f.audit);
    await f.runs.wait(id);
    expect((await f.runs.detail(f.store, f.owner, id)).run).toMatchObject({ status: "completed", imported: 500, published: 1, duplicates: 1 });
    expect(f.photos).toHaveBeenCalledTimes(1);
    expect(f.requests).not.toContain(listing(8));
  });
});
