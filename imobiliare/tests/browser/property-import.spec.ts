import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import type { Listing } from "../../src/lib/types";
import type { PropertyImportBrowserStatus, PropertyImportRun } from "../../src/lib/property-import-types";
import { parseStoriaImportHtml, storiaImportSource } from "../../src/lib/property-import-storia";
import { storiaListing, storiaProperty, storiaSearch } from "../fixtures/storia-import";
import { importedDraftInput } from "../../src/lib/property-import-publish";
import { operatorDatabase } from "./operator";

const headers = { origin: "http://127.0.0.1:3100" };
const photo = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAGklEQVR4nGN8VqHBQApgIkk1w6gG4sBwCFYAm4MBnpzLyYkAAAAASUVORK5CYII=", "base64");
test("admin saved-page import transforms photos, preserves plot size, publishes and rejects duplicate races", async ({ page }) => {
  test.setTimeout(120000);
  expect((await page.request.post("/api/auth", { headers, data: { action: "login", email: "admin@example.test", password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD } })).status()).toBe(200);
  const id = String(Date.now());
  const sourceUrl = `https://www.imobiliare.ro/oferta/casa-de-vanzare-voluntari-${id}`;
  const saved = `<html><head><link rel="canonical" href="${sourceUrl}"><script type="application/ld+json">${JSON.stringify({
    "@type": "RealEstateListing", url: sourceUrl, offers: { price: 250000, priceCurrency: "EUR" },
    mainEntity: {
      "@type": "House", address: { streetAddress: "Strada Testului 12", addressLocality: "Voluntari", addressRegion: "Ilfov", postalCode: "077190" },
      geo: { latitude: 44.48, longitude: 26.14 }, numberOfRooms: 4, numberOfBathroomsTotal: 2,
      floorSize: { value: 120, unitCode: "MTK" }, yearBuilt: 2020,
      additionalProperty: [{ name: "Suprafa\u021b\u0103 teren", value: "600 mp" }],
    },
  })}</script></head><body><script>window.importedScriptExecuted=true</script></body></html>`;
  const preview = await page.request.post("/api/admin/property-imports/preview", { headers, data: { sourceUrl, html: saved, confirmed: true } });
  expect(preview.status()).toBe(200);
  const draft = (await preview.json()).draft;
  expect(draft).toMatchObject({ price: 250000, details: { plotAreaSqm: 600, usableAreaSqm: 120, rooms: 4 } });
  expect(draft.description).toBeUndefined();
  const upload = await page.request.post("/api/admin/property-imports/photos", { headers, multipart: { file: { name: "authorized-source.png", mimeType: "image/png", buffer: photo } } });
  expect(upload.status()).toBe(201);
  const photoUrl = (await upload.json()).url as string;
  expect(photoUrl).toMatch(/^\/api\/media\//);
  const result = await page.request.get(photoUrl!);
  expect(result.headers()["content-type"]).toBe("image/png");
  const transformed = await result.body();
  expect(transformed.equals(photo)).toBe(false);
  expect(transformed[25]).toBe(6);
  expect([transformed.readUInt32BE(16), transformed.readUInt32BE(20)]).not.toEqual([16, 12]);
  const published = await page.request.post("/api/admin/property-imports", { headers, data: { sourceUrl, confirmed: true, listing: {
    ...draft, schemaVersion: 2, description: "A reviewed home with a private garden and a 600 square metre plot.", highlights: [], photos: [photoUrl],
  } } });
  expect(published.status()).toBe(201);
  const listingId = (await published.json()).listing.id as string;
  const listing = (await (await page.request.get(`/api/my-listings/${listingId}`)).json()).listing as Listing;
  expect(listing).toMatchObject({ market: "ro", type: "House", price: 250000, details: { plotAreaSqm: 600, usableAreaSqm: 120, rooms: 4 }, photos: [photoUrl] });
  expect(listing.description).toContain(`Source: ${sourceUrl}`);
  const repeated = await page.request.post("/api/admin/property-imports/preview", { headers, data: { sourceUrl: sourceUrl.replace("casa-de-vanzare", "casa-renamed-de-vanzare"), html: saved, confirmed: true } });
  expect(repeated.status()).toBe(200);
  expect(await repeated.json()).toMatchObject({ existing: true, listingId });
  const { listingPayload } = await import("../../src/lib/property-schema");
  const request = { headers, data: { sourceUrl, listing: listingPayload(listing), confirmed: true } };
  const duplicate = await page.request.post("/api/admin/property-imports", request);
  expect(duplicate.status()).toBe(409);
  const raceUrl = sourceUrl.replace(id, String(Number(id) + 1));
  const races = await Promise.all([0, 1].map(() => page.request.post("/api/admin/property-imports", { headers, data: { ...request.data, sourceUrl: raceUrl } })));
  expect(races.map(response => response.status()).sort()).toEqual([201, 409]);
  const invalid = await page.request.post("/api/admin/property-imports", { headers, data: { ...request.data, sourceUrl: sourceUrl.replace(id, String(Number(id) + 2)), confirmed: false } });
  expect(invalid.status()).toBe(400);
  const original = await page.request.post("/api/media", { headers, multipart: { file: { name: "original.png", mimeType: "image/png", buffer: photo } } });
  expect(original.status()).toBe(201);
  const originalUrl = (await original.json()).url as string;
  const bypass = await page.request.post("/api/admin/property-imports", { headers, data: {
    ...request.data, sourceUrl: sourceUrl.replace(id, String(Number(id) + 3)), listing: { ...request.data.listing, photos: [originalUrl] },
  } });
  expect(bypass.status()).toBe(400);
  expect((await bypass.json()).error).toContain("must be transformed");
});
test("import endpoints deny anonymous, ordinary and impersonated admin sessions", async ({ request }) => {
  const paths = ["/api/admin/property-imports/preview", "/api/admin/property-imports/photos", "/api/admin/property-imports",
    "/api/admin/property-imports/browser", "/api/admin/property-imports/browser/capture", "/api/admin/property-imports/browser/photos",
    "/api/admin/property-imports/browser/search", "/api/admin/property-imports/runs",
    "/api/admin/storia-imports", "/api/admin/storia-imports/photos", "/api/admin/storia-imports/browser",
    "/api/admin/storia-imports/browser/search", "/api/admin/storia-imports/runs",
    `/api/admin/storia-imports/runs/${randomUUID()}/continue`,
    ...["property-imports", "storia-imports"].flatMap(base =>
      ["pause", "resume", "stop"].map(action => `/api/admin/${base}/runs/${randomUUID()}/${action}`))];
  const denied = async () => {
    for (const path of paths) expect((await request.post(path, { headers, data: {} })).status()).toBe(403);
    expect((await request.get("/api/admin/property-imports/browser")).status()).toBe(403);
    expect((await request.delete("/api/admin/property-imports/browser", { headers })).status()).toBe(403);
    expect((await request.get("/api/admin/property-imports/runs")).status()).toBe(403);
    expect((await request.get(`/api/admin/property-imports/runs/${randomUUID()}`)).status()).toBe(403);
    expect((await request.get("/api/admin/storia-imports/browser")).status()).toBe(403);
    expect((await request.delete("/api/admin/storia-imports/browser", { headers })).status()).toBe(403);
    expect((await request.get("/api/admin/storia-imports/runs")).status()).toBe(403);
    expect((await request.get(`/api/admin/storia-imports/runs/${randomUUID()}`)).status()).toBe(403);
  };
  await denied();
  const user = await request.post("/api/auth", { headers, data: { action: "signup", name: "Import permission test", email: `import-${randomUUID()}@example.test`, password: `Test-${randomUUID()}` } });
  expect(user.status()).toBe(200);
  const userId = (await user.json()).user.id as string;
  await denied();
  expect((await request.post("/api/logout", { headers })).status()).toBe(200);
  expect((await request.post("/api/auth", { headers, data: { action: "login", email: "admin@example.test", password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD } })).status()).toBe(200);
  expect((await request.post("/api/admin/impersonation", { headers, data: { userId } })).status()).toBe(200);
  try { await denied(); }
  finally { expect((await request.delete("/api/admin/impersonation", { headers })).status()).toBe(200); }
  expect((await (await request.get("/api/admin/property-imports/browser")).json()).browser).toBeNull();
  expect((await request.post("/api/admin/property-imports/browser/capture", { headers, data: { confirmed: false } })).status()).toBe(400);
  expect((await request.post("/api/admin/property-imports/browser/capture", { headers, data: { confirmed: true } })).status()).toBe(409);
  expect((await request.post("/api/admin/property-imports/browser/photos", { headers, data: { confirmed: true, captureId: randomUUID() } })).status()).toBe(409);
  expect((await request.delete("/api/admin/property-imports/browser", { headers })).status()).toBe(200);
});

test("Storia review publication transforms uploaded photos and preserves the legacy source contract", async ({ request }) => {
  test.setTimeout(120000);
  expect((await request.post("/api/auth", { headers, data: { action: "login", email: "admin@example.test", password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD } })).status()).toBe(200);
  const sourceUrl = storiaListing(Date.now().toString(36));
  const parsed = parseStoriaImportHtml(storiaProperty(sourceUrl), sourceUrl);
  const uploaded = await request.post("/api/admin/storia-imports/photos", { headers, multipart: { file: { name: "fixture.png", mimeType: "image/png", buffer: photo } } });
  expect(uploaded.status()).toBe(201);
  const url = (await uploaded.json()).url as string;
  const storedPhoto = await request.get(url);
  expect(storedPhoto.headers()["content-type"]).toBe("image/png");
  expect((await storedPhoto.body()).equals(photo)).toBe(false);
  const data = { sourceUrl, confirmed: true, listing: {
    ...parsed.draft, schemaVersion: 2, description: "An original factual summary for this reviewed property.", highlights: [], photos: [url],
  } };
  expect((await request.post("/api/admin/property-imports", { headers, data })).status()).toBe(400);
  const published = await request.post("/api/admin/storia-imports", { headers, data });
  expect(published.status()).toBe(201);
  const listing = (await published.json()).listing as Listing;
  expect(listing.id).toBe(storiaImportSource(sourceUrl).listingId);
  expect(listing.description).toContain(`Source: ${sourceUrl}`);
  const duplicate = await request.post("/api/admin/storia-imports", { headers, data: { ...data, sourceUrl: sourceUrl.replace("synthetic-property", "renamed") } });
  expect(duplicate.status()).toBe(409);
  const original = await request.post("/api/media", { headers, multipart: { file: { name: "original.png", mimeType: "image/png", buffer: photo } } });
  expect(original.status()).toBe(201);
  const bypass = await request.post("/api/admin/storia-imports", { headers, data: {
    ...data, sourceUrl: storiaListing(`X${Date.now().toString(36)}`), listing: { ...data.listing, photos: [(await original.json()).url] },
  } });
  expect(bypass.status()).toBe(400);
  expect((await bypass.json()).error).toContain("must be transformed");
  expect((await request.post("/api/admin/storia-imports/runs", { headers, data: { confirmed: true } })).status()).toBe(422);
});

test("imported unknown facts render publicly without invented photos, prices or map pins", async ({ page }) => {
  test.skip(process.env.HOMEATLAS_TEST_MARKET !== "ro", "Imported inventory uses the Romanian market.");
  const login = await page.request.post("/api/auth", { headers, data: {
    action: "login", email: "admin@example.test", password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD,
  } });
  expect(login.status()).toBe(200);
  const ownerId = (await login.json()).user.id as string;
  const url = storiaListing(`Missing${Date.now().toString(36)}`);
  const parsed = parseStoriaImportHtml(storiaProperty(url, false, []), url);
  const input = importedDraftInput(url, { ...parsed.draft, price: undefined,
    details: { ...parsed.draft.details, bathrooms: undefined, usableAreaSqm: undefined, plotAreaSqm: undefined, rooms: undefined },
  }, "A factual imported home with unknown details.");
  const id = storiaImportSource(url).listingId, now = new Date().toISOString();
  const connection = operatorDatabase(), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await connection.prepare("INSERT INTO property_listings (id, owner_id, payload, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, ownerId, JSON.stringify(input), "active", now, now);
    await page.goto(`/homes/${id}`);
    await expect(page.locator(".detail-address")).toHaveText("Adres\u0103 nespecificat\u0103");
    await expect(page.locator(".detail-price")).toHaveText("Pre\u021b nespecificat");
    await expect(page.locator(".detail-gallery")).toContainText("Fotografii indisponibile");
    await expect(page.locator(".detail-gallery img")).toHaveCount(0);
    await expect(page.locator(".map-price")).toHaveCount(0);
    await expect(page.locator(".detail-facts")).toContainText("Nespecificat");
    await page.goto("/?q=&mode=buy");
    const card = page.locator(".property-card").filter({ has: page.locator(`a[href="/homes/${id}"]`) });
    await expect(card).toContainText("Pre\u021b nespecificat");
    await expect(card.locator("img")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await connection.prepare("DELETE FROM property_listings WHERE id = ?").run(id);
    await connection.close();
  }
});

test("admin has one browser-control button, imports search results and manages progress and incomplete properties", async ({ page }) => {
  const ro = process.env.HOMEATLAS_TEST_MARKET === "ro";
  expect((await page.request.post("/api/auth", { headers, data: { action: "login", email: "admin@example.test", password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD } })).status()).toBe(200);
  const uploaded = await page.request.post("/api/admin/storia-imports/photos", { headers, multipart: { file: { name: "fixture.png", mimeType: "image/png", buffer: photo } } });
  expect(uploaded.status()).toBe(201);
  const photoUrl = (await uploaded.json()).url as string;
  const sourceUrl = storiaListing("987654321");
  const parsed = parseStoriaImportHtml(storiaProperty(sourceUrl, false), sourceUrl);
  let browser: PropertyImportBrowserStatus | null = null;
  const searchUrl = storiaSearch;
  let run: PropertyImportRun | undefined;
  const sourceRequests: string[] = [];
  await page.route(/https:\/\/(?:www\.storia\.ro|ireland\.apollo\.olxcdn\.com)\//, route => {
    sourceRequests.push(route.request().url());
    return route.abort();
  });
  await page.route("**/api/admin/storia-imports/browser**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST") {
      expect(path).toBe("/api/admin/storia-imports/browser/search");
      browser = { id: randomUUID(), expiresAt: Date.now() + 1800000, state: "browse", currentUrl: "https://www.storia.ro/" };
      return route.fulfill({ status: 201, json: { browser } });
    }
    if (request.method() === "DELETE") { browser = null; return route.fulfill({ json: { ok: true } }); }
    return route.fulfill({ json: { browser } });
  });
  await page.route("**/api/admin/storia-imports/runs**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() === "POST") {
      if (path.endsWith("/runs")) {
        expect(request.postDataJSON()).toEqual({ confirmed: true });
        run = { id: randomUUID(), status: "running", active: true, limit: 10000, searchUrl,
          imported: 2, published: 1, review: 1, duplicates: 12, currentUrl: sourceUrl, message: "Importing properties." };
        return route.fulfill({ status: 202, json: { id: run.id } });
      }
      if (!run) throw new Error("Missing test run.");
      const command = path.split("/").at(-1);
      run = { ...run, limit: command === "continue" ? run.limit + 10000 : run.limit,
        status: command === "pause" ? "paused" : command === "stop" ? "stopped" : "running", active: command === "resume" || command === "continue" };
      return route.fulfill({ json: { ok: true } });
    }
    if (path.endsWith("/runs")) return route.fulfill({ json: { runs: run ? [run] : [] } });
    return route.fulfill({ json: { run, totalReview: 1, page: 0, reviews: [{
      id: storiaImportSource(sourceUrl).listingId, description: "An original factual summary for review.",
      preview: { ...storiaImportSource(sourceUrl), existing: false, draft: { ...parsed.draft, photos: [photoUrl] },
        warnings: parsed.warnings, missing: ["Address", "Postal code"], photoCount: 1 },
    }] } });
  });
  await page.goto("/admin");
  const section = page.locator(".property-importer");
  await expect(section.getByRole("heading", { name: ro ? "Import din storia.ro" : "Import from storia.ro" })).toBeVisible();
  const open = section.getByRole("button", { name: ro ? "Deschide controlul browserului" : "Open browser control", exact: true });
  await expect(section.getByRole("button")).toHaveCount(1);
  await expect(section.locator('input[type="url"], input[type="file"]')).toHaveCount(0);
  await expect(section.getByText(/Preview import|Previzualizeaz/)).toHaveCount(0);
  await expect(open).toBeEnabled();
  await open.click();
  await expect(page.getByRole("button", { name: ro ? "\u00cenchide browserul" : "Close browser", exact: true })).toBeVisible();
  expect(browser).not.toBeNull();
  await expect(section.getByRole("button", { name: /10[,.]000/ })).toBeDisabled();
  browser = { id: randomUUID(), expiresAt: Date.now() + 1800000, state: "browse", currentUrl: searchUrl };
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator('[name="bulkImportConfirmed"]')).toHaveCount(0);
  const start = section.getByRole("button", { name: /10[,.]000/, exact: false });
  await expect(start).toBeEnabled();
  await start.click();
  await expect(section.locator(".import-run-progress")).toContainText("2 / 10000");
  await expect(section.locator(".import-run-progress")).toContainText("12");
  await expect(start).toBeDisabled();
  await section.getByRole("button", { name: ro ? "Suspend\u0103 importul" : "Pause import", exact: true }).click();
  await expect(section.getByRole("button", { name: ro ? "Reia importul" : "Resume import", exact: true })).toBeEnabled();
  await section.getByRole("button", { name: ro ? "Reia importul" : "Resume import", exact: true }).click();
  await expect(section.getByRole("button", { name: ro ? "Reia importul" : "Resume import", exact: true })).toBeDisabled();
  await section.getByRole("button", { name: ro ? "Opre\u0219te importul" : "Stop import", exact: true }).click();
  await section.getByRole("button", { name: /987654321/ }).click();
  await expect(page.locator('[name="price"]')).toHaveValue("250000");
  await expect(page.locator('[name="details.plotAreaSqm"]')).toHaveValue("600");
  await expect(page.locator('textarea[name="description"]')).toHaveValue("An original factual summary for review.");
  await page.locator('[name="price"]').fill("245000");
  await expect(page.locator(".photo-preview img")).toHaveCount(1);
  await expect(page.locator('[name="price"]')).toHaveValue("245000");
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  const finishBatch = () => {
    if (!run) throw new Error("Missing test run.");
    run = { ...run, status: "completed", active: false, imported: run.limit, published: run.limit, review: 0,
      message: "Batch limit reached. Continue to import the next batch." };
  };
  for (const limit of [20000, 30000]) {
    finishBatch();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await section.getByRole("button", { name: ro ? "Continu\u0103 cu \u00eenc\u0103 10.000" : "Continue with another 10,000", exact: true }).click();
    await expect(section.locator(".import-run-progress")).toContainText(`/ ${limit}`);
  }
  await section.getByRole("button", { name: ro ? "Opre\u0219te importul" : "Stop import", exact: true }).click();
  await page.getByRole("button", { name: ro ? "\u00cenchide browserul" : "Close browser", exact: true }).click();
  await expect(open).toBeEnabled();
  await expect(start).toBeDisabled();
  await expect(page.locator('[name="price"]')).toHaveValue("245000");
  expect(sourceRequests).toEqual([]);
});

test("visible browser API opens blank and isolates separate admin logins", async ({ request, playwright }) => {
  test.skip(process.platform !== "win32" && !process.env.DISPLAY, "A visible browser requires a graphical desktop.");
  const login = { headers, data: { action: "login", email: "admin@example.test", password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD } };
  expect((await request.post("/api/auth", login)).status()).toBe(200);
  const other = await playwright.request.newContext({ baseURL: "http://127.0.0.1:3100" });
  try {
    expect((await other.post("/api/auth", login)).status()).toBe(200);
    const opened = await request.post("/api/admin/property-imports/browser", { headers, data: {} });
    expect(opened.status()).toBe(201);
    const browser = (await opened.json()).browser as PropertyImportBrowserStatus;
    expect(browser).toMatchObject({ state: "browse", currentUrl: "about:blank" });
    expect((await (await request.get("/api/admin/property-imports/browser")).json()).browser.id).toBe(browser.id);
    expect((await (await other.get("/api/admin/property-imports/browser")).json()).browser).toBeNull();
    expect((await other.delete("/api/admin/property-imports/browser", { headers })).status()).toBe(200);
    expect((await other.post("/api/admin/property-imports/browser/capture", { headers, data: { confirmed: true } })).status()).toBe(409);
    expect((await (await request.get("/api/admin/property-imports/browser")).json()).browser.id).toBe(browser.id);
  } finally {
    expect((await request.delete("/api/admin/property-imports/browser", { headers })).status()).toBe(200);
    await other.dispose();
  }
  expect((await (await request.get("/api/admin/property-imports/browser")).json()).browser).toBeNull();
});
