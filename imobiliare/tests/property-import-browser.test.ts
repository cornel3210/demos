import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { maxImportHtmlBytes } from "../src/lib/property-import-source";

const fake = vi.hoisted(() => {
  const response = { ok: vi.fn(), status: vi.fn(), headers: vi.fn() };
  const page = { goto: vi.fn(), url: vi.fn(), mainFrame: vi.fn(), title: vi.fn(), content: vi.fn(), waitForSelector: vi.fn() };
  const session = { on: vi.fn(), send: vi.fn() };
  const context = { newPage: vi.fn(), route: vi.fn(), routeWebSocket: vi.fn(), newCDPSession: vi.fn() };
  const browser = { newContext: vi.fn(), close: vi.fn() };
  return { response, page, session, context, browser, launch: vi.fn(), now: 1_800_000_000_000 };
});
vi.mock("playwright", () => ({ chromium: { launch: fake.launch } }));
import { fetchImportPage } from "../src/lib/property-import-browser";

const sourceUrl = "https://www.imobiliare.ro/oferta/apartament-de-vanzare-bucuresti-90000007";
const retrieve = () => {
  fake.now += 16 * 60_000;
  return fetchImportPage(sourceUrl);
};
beforeEach(() => {
  vi.resetAllMocks();
  fake.now += 16 * 60_000;
  vi.spyOn(Date, "now").mockImplementation(() => fake.now);
  vi.stubEnv("HOMEATLAS_IMPORT_BROWSER_CHANNEL", "msedge");
  vi.stubEnv("HOMEATLAS_IMPORT_BROWSER_HEADLESS", "false");
  fake.launch.mockResolvedValue(fake.browser);
  fake.browser.newContext.mockResolvedValue(fake.context);
  fake.context.newPage.mockResolvedValue(fake.page);
  fake.context.newCDPSession.mockResolvedValue(fake.session);
  fake.session.send.mockResolvedValue({ frameTree: { frame: { id: "main" } } });
  fake.page.goto.mockResolvedValue(fake.response);
  fake.response.ok.mockReturnValue(true);
  fake.response.status.mockReturnValue(200);
  fake.response.headers.mockReturnValue({ "content-type": "text/html; charset=utf-8" });
  fake.page.url.mockReturnValue(sourceUrl);
  fake.page.title.mockResolvedValue("Apartment for sale");
  fake.page.content.mockResolvedValue("<h1>Apartment</h1>");
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("Playwright source retrieval", () => {
  it("loads rendered HTML in a fresh browser session and always closes it", async () => {
    await expect(fetchImportPage(`${sourceUrl}?tracking=x`)).resolves.toBe("<h1>Apartment</h1>");
    expect(fake.launch).toHaveBeenCalledWith({ channel: "msedge", headless: false, timeout: 30000 });
    expect(fake.browser.newContext).toHaveBeenCalledWith({ acceptDownloads: false, serviceWorkers: "block" });
    expect(fake.page.goto).toHaveBeenCalledWith(sourceUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    expect(fake.browser.close).toHaveBeenCalledOnce();
  });
  it("reports blocked responses and challenges instead of parsing them as listings", async () => {
    fake.response.ok.mockReturnValue(false);
    fake.response.status.mockReturnValue(403);
    await expect(retrieve()).rejects.toThrow("HTTP 403");
    fake.response.ok.mockReturnValue(true);
    fake.page.title.mockResolvedValue("Just a moment...");
    await expect(retrieve()).rejects.toThrow("session was blocked");
    expect(fake.browser.close).toHaveBeenCalledTimes(2);
  });
  it("rejects foreign final URLs, non-HTML responses and oversized rendered pages", async () => {
    fake.page.url.mockReturnValue(sourceUrl.replace("90000007", "90000008"));
    await expect(retrieve()).rejects.toThrow("different source listing");
    fake.page.url.mockReturnValue(sourceUrl);
    fake.response.headers.mockReturnValue({ "content-type": "application/json" });
    await expect(retrieve()).rejects.toThrow("content type");
    fake.response.headers.mockReturnValue({ "content-type": "text/html" });
    fake.page.content.mockResolvedValue("x".repeat(maxImportHtmlBytes + 1));
    await expect(retrieve()).rejects.toThrow("2 MB");
    expect(fake.browser.close).toHaveBeenCalledTimes(3);
  });
  it("blocks private requests and iframe navigation before contacting them", async () => {
    await fetchImportPage(sourceUrl);
    const handler = fake.context.route.mock.calls[0][1];
    const frame = {};
    const makeRoute = (url: string, resourceType: string, navigation = false, main = false) => ({
      request: () => ({ url: () => url, resourceType: () => resourceType, isNavigationRequest: () => navigation, frame: () => main ? frame : {} }),
      continue: vi.fn(), abort: vi.fn(),
    });
    fake.page.mainFrame.mockReturnValue(frame);
    for (const route of [
      makeRoute("https://www.imobiliare.ro/api/private", "script"),
      makeRoute("https://127.0.0.1/private", "image"),
      makeRoute(sourceUrl, "document", true),
      makeRoute(sourceUrl.replace("90000007", "90000008"), "document", true, true),
    ]) {
      await handler(route);
      expect(route.abort).toHaveBeenCalledWith("blockedbyclient");
      expect(route.continue).not.toHaveBeenCalled();
    }
    const asset = makeRoute("https://assets.imobiliare.ro/theme/site.js", "script");
    await handler(asset);
    expect(asset.continue).toHaveBeenCalledOnce();
  });
  it("rejects unsafe redirect responses before following them, while allowing same-listing redirects", async () => {
    fake.page.goto.mockImplementation(async () => {
      const handler = fake.session.on.mock.calls[0][1];
      await handler({ requestId: "safe", frameId: "main", resourceType: "Document", responseStatusCode: 302,
        request: { url: sourceUrl }, responseHeaders: [{ name: "Location", value: sourceUrl.replace("bucuresti", "renamed") }] });
      expect(fake.session.send).toHaveBeenCalledWith("Fetch.continueRequest", { requestId: "safe" });
      await handler({ requestId: "unsafe", frameId: "main", resourceType: "Document", responseStatusCode: 302,
        request: { url: sourceUrl }, responseHeaders: [{ name: "Location", value: "http://127.0.0.1/private" }] });
      throw new Error("Navigation aborted");
    });
    await expect(fetchImportPage(sourceUrl)).rejects.toThrow("unsafe redirect");
    expect(fake.session.send).toHaveBeenCalledWith("Fetch.failRequest", { requestId: "unsafe", errorReason: "BlockedByClient" });
    expect(fake.browser.close).toHaveBeenCalledOnce();
  });
  it("bounds concurrent imports and releases its slot after launch or navigation failure", async () => {
    let release!: () => void;
    fake.page.goto.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return fake.response;
    });
    const running = fetchImportPage(sourceUrl);
    await vi.waitFor(() => expect(fake.page.goto).toHaveBeenCalledOnce());
    await expect(fetchImportPage(sourceUrl)).rejects.toThrow("Another browser import");
    release();
    await running;
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.launch.mockRejectedValueOnce(new Error("Browser missing"));
    await expect(retrieve()).rejects.toThrow("installed browser/display configuration");
    fake.page.goto.mockRejectedValueOnce(new Error("Timeout"));
    await expect(retrieve()).rejects.toThrow("Unable to load");
    await expect(retrieve()).resolves.toContain("<h1>");
  });
  it("spaces manual imports and pauses source requests for 15 minutes after a block without retries", async () => {
    await expect(fetchImportPage(sourceUrl)).resolves.toContain("<h1>");
    await expect(fetchImportPage(sourceUrl)).rejects.toThrow("paused");
    expect(fake.launch).toHaveBeenCalledOnce();
    fake.now += 60_001;
    fake.response.ok.mockReturnValue(false);
    fake.response.status.mockReturnValue(429);
    await expect(fetchImportPage(sourceUrl)).rejects.toThrow("No retry was attempted");
    fake.now += 60_001;
    await expect(fetchImportPage(sourceUrl)).rejects.toThrow("paused");
    expect(fake.launch).toHaveBeenCalledTimes(2);
    fake.now += 15 * 60_000;
    fake.response.ok.mockReturnValue(true);
    await expect(fetchImportPage(sourceUrl)).resolves.toContain("<h1>");
  });
});
