import { randomUUID } from "node:crypto";
import { type Browser, type BrowserContext, type Page } from "playwright";
import { HttpError } from "./http";
import { importSource, maxImportHtmlBytes, parseImportHtml } from "./property-import-source";
import type { PropertyImportBrowserStatus } from "./property-import-types";
import { launchOrdinaryImportBrowser } from "./property-import-native-browser";
import { imobiliareImportProvider, storiaImportProvider, type PropertyImportProvider } from "./property-import-provider";

type Capture = {
  id: string;
  source: ReturnType<typeof importSource>;
  result: ReturnType<typeof parseImportHtml>;
  storedPhotos?: string[];
};
type Entry = {
  id: string; browser: Browser; context: BrowserContext; expiresAt: number;
  timer: ReturnType<typeof setTimeout>; busy: boolean; capture?: Capture;
  dispose: () => Promise<void>;
  closing?: Promise<void>;
  responses: WeakMap<Page, { status: number; url: string; contentType: string }>;
};
const blockedTitle = /attention required|just a moment|access denied|verify you are human|captcha/i;

export class ImportBrowserSessions {
  private entries = new Map<string, Entry>();
  private opening = new Set<string>();

  constructor(private launch?: () => Promise<Browser>,
    private lifetimeMs = 30 * 60_000, private maximum = 4, private profileRoot?: string) {}

  private entry(owner: string) {
    const entry = this.entries.get(owner);
    if (!entry || !entry.browser.isConnected())
      throw new HttpError(409, "Open a property browser first. A closed or expired browser cannot be imported.");
    if (Date.now() >= entry.expiresAt)
      throw new HttpError(409, "The property browser expired. Close it and open a new browser.");
    return entry;
  }

  private async selectedPage(entry: Entry) {
    const pages = entry.context.pages().filter(page => !page.isClosed());
    return pages.length === 1 ? pages[0] : undefined;
  }

  async open(owner: string): Promise<PropertyImportBrowserStatus> {
    if (this.opening.has(owner) || this.entries.has(owner))
      throw new HttpError(409, "A property browser is already open or opening for this login.");
    if (this.entries.size + this.opening.size >= this.maximum)
      throw new HttpError(429, "All property browser slots are in use. Close an unused browser and try again.");
    this.opening.add(owner);
    let browser: Browser | undefined;
    let dispose: (() => Promise<void>) | undefined;
    try {
      let context: BrowserContext;
      if (this.launch) {
        browser = await this.launch();
        const launched = browser;
        dispose = () => launched.close();
        context = await browser.newContext({ acceptDownloads: false, viewport: null });
      } else {
        const ordinary = await launchOrdinaryImportBrowser(owner, this.profileRoot);
        browser = ordinary.browser; context = ordinary.context; dispose = ordinary.close;
      }
      const trackPage = (page: Page) => {
        page.once("close", () => {
          if (this.entries.get(owner)?.context === context && !context.pages().length)
            void this.close(owner).catch(error => console.error("Property browser window cleanup failed", error));
        });
      };
      context.on("page", trackPage);
      context.pages().forEach(trackPage);
      const responses: Entry["responses"] = new WeakMap();
      context.on("response", response => {
        const request = response.request();
        if (request.isNavigationRequest() && !request.frame().parentFrame())
          responses.set(request.frame().page(), {
            status: response.status(), url: response.url(),
            contentType: response.headers()["content-type"]?.split(";")[0].trim() ?? "",
          });
      });
      const blank = await context.newPage();
      for (const page of context.pages()) if (page !== blank) await page.close();
      const id = randomUUID();
      const timer = setTimeout(() => {
        if (this.entries.get(owner)?.id === id)
          void this.close(owner).catch(error => console.error("Property browser expiry cleanup failed", error));
      }, this.lifetimeMs);
      timer.unref();
      const entry: Entry = { id, browser, context, responses, timer, dispose, busy: false, expiresAt: Date.now() + this.lifetimeMs };
      this.entries.set(owner, entry);
      browser.on("disconnected", () => {
        clearTimeout(entry.timer);
        if (this.entries.get(owner) === entry) this.entries.delete(owner);
      });
      return { id: entry.id, expiresAt: entry.expiresAt, state: "browse", currentUrl: "about:blank" };
    } catch (error) {
      await dispose?.();
      if (error instanceof HttpError) throw error;
      console.error("Unable to open property browser", error);
      throw new HttpError(503, "Unable to open a visible property browser. This feature needs an installed browser and a graphical desktop on the application server.");
    } finally { this.opening.delete(owner); }
  }

  async status(owner: string): Promise<PropertyImportBrowserStatus | null> {
    const entry = this.entries.get(owner);
    if (!entry) return null;
    if (!entry.browser.isConnected() || Date.now() >= entry.expiresAt) {
      await this.close(owner);
      return null;
    }
    let page: Page | undefined;
    let state: PropertyImportBrowserStatus["state"] = "loading";
    try {
      page = await this.selectedPage(entry);
      if (!page) state = "ambiguous";
      else if ((entry.responses.get(page)?.status ?? 0) >= 400 || blockedTitle.test(await page.title())) state = "blocked";
      else {
        state = "browse";
        try {
          const provider = new URL(page.url()).hostname.replace(/^www\./, "") === "storia.ro" ? storiaImportProvider : imobiliareImportProvider;
          provider.source(page.url());
          state = await page.locator('script[type="application/ld+json"], h1').count() ? "listing" : "loading";
        }
        catch (error) { if (!(error instanceof HttpError)) throw error; }
      }
    } catch (error) {
      if (!(error instanceof Error) || !/Execution context was destroyed|has been closed|Cannot find context|frame was detached/i.test(error.message)) throw error;
      state = "loading";
    }
    return { id: entry.id, expiresAt: entry.expiresAt, state, currentUrl: page?.url() ?? null };
  }

  async capture(owner: string) {
    const entry = this.entry(owner);
    if (entry.busy) throw new HttpError(409, "Another property browser import is running. Wait for it to finish.");
    entry.busy = true;
    try { return await this.read(entry); }
    finally { entry.busy = false; }
  }

  private async read(entry: Entry, selected?: Page, provider = imobiliareImportProvider) {
    try {
      const page = selected ?? await this.selectedPage(entry);
      if (!page) throw new HttpError(422, "Keep one property browser tab open while importing.");
      const source = provider.source(page.url());
      const response = entry.responses.get(page);
      if (!response || new URL(response.url).origin !== new URL(page.url()).origin || response.status >= 400 || blockedTitle.test(await page.title()))
        throw new HttpError(422, "The selected source page is blocked or not ready. Open the listing normally in the property browser; no retry was attempted.");
      const matchesListing = (url: string) => {
        try { return provider.source(url).listingId === source.listingId; }
        catch (error) { if (!(error instanceof HttpError)) throw error; return false; }
      };
      // Client-side navigation can replace the listing without a new document response.
      if (!matchesListing(response.url)) {
        const canonical = await page.evaluate(() =>
          document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href ??
          document.querySelector<HTMLMetaElement>('meta[property="og:url"]')?.content);
        if (!canonical || !matchesListing(canonical))
          throw new HttpError(422, "The listing is not ready. Finish opening it in the property browser before importing.");
      }
      if (!["text/html", "application/xhtml+xml"].includes(response.contentType))
        throw new HttpError(422, "The selected browser page is not an HTML listing.");
      if (!await page.locator('script[type="application/ld+json"], h1').count())
        throw new HttpError(422, "The listing is not ready. Finish opening it in the property browser before importing.");
      const html = await page.content();
      if (Buffer.byteLength(html, "utf8") > maxImportHtmlBytes) throw new HttpError(413, "The source HTML exceeds 2 MB.");
      if (provider.source(page.url()).listingId !== source.listingId)
        throw new HttpError(409, "The selected property changed during capture. Select the property and import it again.");
      const capture: Capture = { id: randomUUID(), source, result: provider.parse(html, source.sourceUrl) };
      entry.capture = capture;
      return capture;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      console.error("Property browser capture failed", error);
      throw new HttpError(422, "Unable to read the selected property tab. Finish opening the page and try importing it again; the page was not reloaded.");
    }
  }

  async automate<T>(owner: string, operation: (page: Page, capture: () => Promise<Capture>) => Promise<T>, provider: PropertyImportProvider = imobiliareImportProvider) {
    const entry = this.entry(owner);
    if (entry.busy) throw new HttpError(409, "Another property browser import is running. Wait for it to finish.");
    const page = await this.selectedPage(entry);
    if (!page) throw new HttpError(422, "Keep one property browser tab open while importing.");
    entry.busy = true;
    const expire = (milliseconds: number) => {
      clearTimeout(entry.timer);
      entry.expiresAt = Date.now() + milliseconds;
      entry.timer = setTimeout(() => {
        if (this.entries.get(owner) === entry)
          void this.close(owner).catch(error => console.error("Property browser expiry cleanup failed", error));
      }, milliseconds);
      entry.timer.unref();
    };
    expire(12 * 60 * 60_000);
    try { return await operation(page, () => this.read(entry, page, provider)); }
    finally { entry.busy = false; if (this.entries.get(owner) === entry) expire(this.lifetimeMs); }
  }

  async openSearch(owner: string, provider = imobiliareImportProvider) {
    await this.open(owner);
    try {
      await this.automate(owner, async page => {
        await page.goto(provider.homepage, { waitUntil: "domcontentloaded", timeout: 45000 });
      });
    } catch (error) {
      console.error("Property search browser navigation failed", error);
      throw new HttpError(422, "The search browser opened but the source did not finish loading. Check the browser window; no retry was attempted.");
    }
    return this.status(owner);
  }

  async photos(owner: string, captureId: string, store: (urls: string[]) => Promise<string[]>) {
    const entry = this.entry(owner);
    if (entry.busy) throw new HttpError(409, "Another property browser import is running. Wait for it to finish.");
    const capture = entry.capture;
    if (!capture || capture.id !== captureId)
      throw new HttpError(409, "This browser capture is no longer current. Import the selected property again.");
    if (capture.storedPhotos) return capture.storedPhotos;
    entry.busy = true;
    try {
      capture.storedPhotos = await store(capture.result.photos);
      return capture.storedPhotos;
    } finally { entry.busy = false; }
  }

  async close(owner: string) {
    const entry = this.entries.get(owner);
    if (!entry) return;
    if (!entry.closing) entry.closing = (async () => {
      try {
        await entry.dispose();
        clearTimeout(entry.timer);
        if (this.entries.get(owner) === entry) this.entries.delete(owner);
      } finally { entry.closing = undefined; }
    })();
    await entry.closing;
  }
}

const globalBrowsers = globalThis as typeof globalThis & { homeAtlasImportBrowsers?: ImportBrowserSessions };
export const importBrowsers = globalBrowsers.homeAtlasImportBrowsers ??= new ImportBrowserSessions();
