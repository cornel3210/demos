import { afterEach, describe, expect, it, vi } from "vitest";
import { chromium } from "playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ImportBrowserSessions } from "../src/lib/property-import-sessions";
import { maxImportHtmlBytes } from "../src/lib/property-import-source";

const sourceUrl = "https://www.imobiliare.ro/oferta/casa-de-vanzare-voluntari-90000001";
const secondUrl = sourceUrl.replace("90000001", "90000002");
const imageUrl = "https://i.roamcdn.net/prop/imo/test/listing.png";
const managers: ImportBrowserSessions[] = [];
const owners = ["first-login", "other-login"];
const profileRoots: string[] = [];

function fixture(url: string) {
  return `<html><head><title>Listing fixture</title><link rel="canonical" href="${url}">
    <script type="application/ld+json">${JSON.stringify({
      "@type": "RealEstateListing", url, offers: { price: 250000, priceCurrency: "EUR" },
      mainEntity: { "@type": "House", numberOfRooms: 4, floorSize: { value: 120, unitCode: "MTK" },
        image: [imageUrl], additionalProperty: [{ name: "Suprafata teren", value: "600 mp" }],
        description: "Marketing text must not be copied." },
    })}</script></head><body><h1>Listing fixture</h1></body></html>`;
}
async function setup(lifetime = 60_000, maximum = 4, visible = false) {
  const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chromium", headless: !visible });
  const manager = new ImportBrowserSessions(async () => browser, lifetime, maximum);
  managers.push(manager);
  await manager.open(owners[0]);
  const context = browser.contexts()[0];
  const requests: string[] = [];
  // Every request is fulfilled locally, including URLs that resemble real listings.
  await context.route("**/*", route => {
    const url = route.request().url();
    requests.push(url);
    return route.fulfill({ contentType: "text/html", body: fixture(url) });
  });
  return { manager, browser, context, page: context.pages()[0], requests };
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(managers.splice(0).flatMap(manager => owners.map(owner => manager.close(owner))));
  for (const root of profileRoots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  vi.restoreAllMocks();
}, 30_000);

describe("interactive property browser sessions (offline real Chromium)", { timeout: 20_000 }, () => {
  it("opens blank, binds ownership, captures existing DOM without navigation and keeps the browser open", async () => {
    const { manager, browser, page, requests } = await setup();
    expect(await manager.status(owners[0])).toMatchObject({ state: "browse", currentUrl: "about:blank" });
    expect(requests).toEqual([]);
    expect(await manager.status(owners[1])).toBeNull();
    await expect(manager.capture(owners[1])).rejects.toThrow("Open a property browser first");
    await expect(manager.open(owners[0])).rejects.toThrow("already open");
    await page.goto(sourceUrl);
    await page.evaluate(() => { location.hash = "photos"; });
    const navigations = vi.spyOn(page, "goto");
    expect(await manager.status(owners[0])).toMatchObject({ state: "listing" });
    const captured = await manager.capture(owners[0]);
    expect(captured.source.sourceUrl).toBe(sourceUrl);
    expect(captured.result.draft).toMatchObject({ price: 250000, details: { rooms: 4, usableAreaSqm: 120, plotAreaSqm: 600 }, photos: [] });
    expect(captured.result.draft).not.toHaveProperty("description");
    expect(captured.result.photos).toEqual([imageUrl]);
    expect(navigations).not.toHaveBeenCalled();
    expect(requests).toEqual([sourceUrl]);
    expect(browser.isConnected()).toBe(true);
    expect(page.url()).toBe(`${sourceUrl}#photos`);
  });

  describe.skipIf(process.platform !== "win32" && !process.env.DISPLAY)("ordinary installed browser control (offline)", { timeout: 60000 }, () => {
    it("preserves its own cookies when reopened, keeps other logins isolated, and always opens blank", async () => {
      const root = await mkdtemp(join(tmpdir(), "homeatlas-ordinary-browser-"));
      profileRoots.push(root);
      const manager = new ImportBrowserSessions(undefined, 60000, 4, root);
      managers.push(manager);
      expect(await manager.open(owners[0])).toMatchObject({ state: "browse", currentUrl: "about:blank" });
      await manager.automate(owners[0], async page => {
        await page.context().route("**/*", route => route.fulfill({ contentType: "text/html", body: fixture(sourceUrl) }));
        await page.goto(sourceUrl);
        await page.context().addCookies([{
          name: "test-import-preference", value: "kept", domain: "www.imobiliare.ro", path: "/",
          expires: Math.floor(Date.now() / 1000) + 3600, secure: true, sameSite: "Lax",
        }]);
      });
      await manager.close(owners[0]);
      await manager.open(owners[1]);
      await manager.automate(owners[1], async page => {
        expect(await page.context().cookies("https://www.imobiliare.ro/")).toEqual([]);
      });
      await manager.close(owners[1]);
      expect(await manager.open(owners[0])).toMatchObject({ state: "browse", currentUrl: "about:blank" });
      await manager.automate(owners[0], async page => {
        expect(await page.context().cookies("https://www.imobiliare.ro/")).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: "test-import-preference", value: "kept" }),
        ]));
      });
    });
    it("releases ordinary Chrome control when its last window closes", async () => {
      const root = await mkdtemp(join(tmpdir(), "homeatlas-ordinary-browser-"));
      profileRoots.push(root);
      const manager = new ImportBrowserSessions(undefined, 60000, 4, root);
      managers.push(manager);
      await manager.open(owners[0]);
      const browser = await manager.automate(owners[0], async page => {
        const browser = page.context().browser()!;
        await page.close();
        return browser;
      });
      await vi.waitFor(() => expect(browser.isConnected()).toBe(false), { timeout: 10000 });
      expect(await manager.status(owners[0])).toBeNull();
    });
  });

  it("rejects multiple tabs rather than guessing which search or property to import", async () => {
    const { manager, context, page, requests } = await setup();
    await page.goto(sourceUrl);
    const second = await context.newPage();
    await second.goto(secondUrl);
    await expect(manager.capture(owners[0])).rejects.toThrow("Keep one property browser");
    expect(await manager.status(owners[0])).toMatchObject({ state: "ambiguous" });
    await page.close();
    expect((await manager.capture(owners[0])).source.sourceUrl).toBe(secondUrl);
    expect(requests).toHaveLength(2);
  });

  it("supports manual client-side navigation but refuses stale metadata from the previous page", async () => {
    const { manager, page, requests } = await setup();
    const homepage = "https://www.imobiliare.ro/";
    await page.goto(homepage);
    await page.evaluate(url => { history.pushState(null, "", url); }, sourceUrl);
    await expect(manager.capture(owners[0])).rejects.toThrow("listing is not ready");
    await page.setContent(fixture(sourceUrl));
    expect((await manager.capture(owners[0])).source.sourceUrl).toBe(sourceUrl);
    await page.evaluate(url => { history.pushState(null, "", url); }, secondUrl);
    await expect(manager.capture(owners[0])).rejects.toThrow("listing is not ready");
    await page.setContent(fixture(secondUrl));
    expect((await manager.capture(owners[0])).source.sourceUrl).toBe(secondUrl);
    expect(requests).toEqual([homepage]);
  });

  it("gives automation exclusive access and captures each property without a second navigation", async () => {
    const { manager, page, requests } = await setup();
    await manager.automate(owners[0], async (controlled, capture) => {
      expect(controlled).toBe(page);
      await controlled.goto(sourceUrl);
      await expect(manager.capture(owners[0])).rejects.toThrow("Another property browser import");
      expect((await capture()).source.sourceUrl).toBe(sourceUrl);
      await controlled.goto(secondUrl);
      expect((await capture()).source.sourceUrl).toBe(secondUrl);
    });
    expect(requests).toEqual([sourceUrl, secondUrl]);
    expect((await manager.capture(owners[0])).source.sourceUrl).toBe(secondUrl);
  });

  it("keeps photo batches tied to their capture, serializes imports and stores each batch only once", async () => {
    const { manager, page, requests } = await setup();
    await page.goto(sourceUrl);
    const old = await manager.capture(owners[0]);
    const current = await manager.capture(owners[0]);
    const store = vi.fn(async () => ["/api/media/transformed-photo"]);
    await expect(manager.photos(owners[1], current.id, store)).rejects.toThrow("Open a property browser first");
    await expect(manager.photos(owners[0], old.id, store)).rejects.toThrow("no longer current");
    let finish!: (photos: string[]) => void;
    const pending = manager.photos(owners[0], current.id, urls => {
      expect(urls).toEqual([imageUrl]);
      return new Promise(resolve => { finish = resolve; });
    });
    await expect(manager.capture(owners[0])).rejects.toThrow("Another property browser import");
    finish(["/api/media/transformed-photo"]);
    await expect(pending).resolves.toEqual(["/api/media/transformed-photo"]);
    await expect(manager.photos(owners[0], current.id, store)).resolves.toEqual(["/api/media/transformed-photo"]);
    expect(store).not.toHaveBeenCalled();
    expect(requests).toEqual([sourceUrl]);
  });

  it("fails explicitly on blocks, challenges, non-listing pages and oversized DOM without retrying", async () => {
    const { manager, context, page, requests } = await setup();
    await context.route("**/*", route => {
      requests.push(route.request().url());
      return route.fulfill({ status: 403, contentType: "text/html", body: "<title>Access denied</title><h1>Blocked</h1>" });
    });
    await page.goto(sourceUrl);
    expect(await manager.status(owners[0])).toMatchObject({ state: "blocked" });
    await expect(manager.capture(owners[0])).rejects.toThrow("blocked or not ready");
    expect(requests).toEqual([sourceUrl]);
    await context.unroute("**/*");
    await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: fixture(route.request().url()) }));
    await page.goto(sourceUrl);
    await page.evaluate(() => { document.title = "Just a moment"; });
    await expect(manager.capture(owners[0])).rejects.toThrow("blocked or not ready");
    await page.goto("https://example.test/not-a-listing");
    await expect(manager.capture(owners[0])).rejects.toThrow();
    await page.goto(sourceUrl);
    await page.evaluate(length => { document.body.textContent = "x".repeat(length); }, maxImportHtmlBytes);
    await expect(manager.capture(owners[0])).rejects.toThrow("exceeds 2 MB");
  });

  it("leaves failed photo imports retryable without losing the factual capture", async () => {
    const { manager, page } = await setup();
    await page.goto(sourceUrl);
    const capture = await manager.capture(owners[0]);
    await expect(manager.photos(owners[0], capture.id, async () => { throw new Error("Photo download blocked"); })).rejects.toThrow("Photo download blocked");
    await expect(manager.photos(owners[0], capture.id, async () => ["/api/media/transformed"])).resolves.toEqual(["/api/media/transformed"]);
    expect(capture.result.draft.price).toBe(250000);
    expect(capture.result.draft.photos).toEqual([]);
  });

  it("releases capacity and closes the owned process when the last window closes", async () => {
    const { manager, browser, page } = await setup(60_000, 1);
    await expect(manager.open(owners[1])).rejects.toThrow("slots are in use");
    await page.close();
    await vi.waitFor(() => expect(browser.isConnected()).toBe(false));
    expect(await manager.status(owners[0])).toBeNull();
    await manager.close(owners[0]);
  });

  it("automatically closes expired sessions without visiting the source", async () => {
    const { manager, browser, requests } = await setup(150);
    await vi.waitFor(() => expect(browser.isConnected()).toBe(false), { timeout: 3000 });
    expect(await manager.status(owners[0])).toBeNull();
    expect(requests).toEqual([]);
  });
});
