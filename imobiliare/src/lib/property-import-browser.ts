import { chromium, type Browser } from "playwright";
import { HttpError } from "./http";
import { importSource, maxImportHtmlBytes } from "./property-import-source";

let importing = false;
let nextImportAt = 0;
const minimumImportIntervalMs = 60_000;
const blockedImportCooldownMs = 15 * 60_000;

function allowedAsset(url: URL, resourceType: string) {
  return url.protocol === "https:" && !url.username && !url.password && !url.port &&
    ["imobiliare.ro", "www.imobiliare.ro", "assets.imobiliare.ro", "i.roamcdn.net"].includes(url.hostname) &&
    ["script", "stylesheet"].includes(resourceType.toLowerCase()) &&
    !/^\/(?:api|account|cont|crm|cdn-cgi)(?:\/|$)/i.test(url.pathname);
}

export async function fetchImportPage(value: string) {
  const source = importSource(value);
  if (importing) throw new HttpError(429, "Another browser import is running. Please wait for it to finish.");
  if (Date.now() < nextImportAt) throw new HttpError(429,
    `Source browser access is paused. Wait ${Math.ceil((nextImportAt - Date.now()) / 1000)} seconds, or use a saved HTML copy.`);
  const channel = process.env.HOMEATLAS_IMPORT_BROWSER_CHANNEL ?? (process.platform === "win32" ? "msedge" : "chromium");
  const headless = process.env.HOMEATLAS_IMPORT_BROWSER_HEADLESS ?? (process.platform === "win32" ? "false" : "true");
  if (!["msedge", "chrome", "chromium"].includes(channel) || !["true", "false"].includes(headless))
    throw new HttpError(503, "Invalid import browser configuration. Choose msedge, chrome or chromium and a true/false headless setting.");

  importing = true;
  nextImportAt = Date.now() + minimumImportIntervalMs;
  let browser: Browser | undefined;
  let navigationError: HttpError | undefined;
  let closing = false;
  try {
    browser = await chromium.launch({ channel, headless: headless === "true", timeout: 30000 });
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });
    const page = await context.newPage();
    let navigations = 0;
    await context.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.isNavigationRequest()) {
        let allowed = false;
        if (request.frame() === page.mainFrame() && ++navigations <= 4) {
          try { allowed = importSource(url.href).sourceId === source.sourceId; }
          catch (error) { if (!(error instanceof HttpError)) throw error; }
        }
        return allowed ? route.continue() : route.abort("blockedbyclient");
      }
      return allowedAsset(url, request.resourceType()) ? route.continue() : route.abort("blockedbyclient");
    });
    await context.routeWebSocket("**/*", socket => socket.close());
    const session = await context.newCDPSession(page);
    const { frameTree } = await session.send("Page.getFrameTree");
    let redirects = 0;
    // Playwright routes skip redirect hops; pause responses before following them.
    session.on("Fetch.requestPaused", async event => {
      try {
        const mainDocument = event.resourceType === "Document" && event.frameId === frameTree.frame.id;
        if ([301, 302, 303, 307, 308].includes(event.responseStatusCode ?? 0)) {
          const location = event.responseHeaders?.find(header => header.name.toLowerCase() === "location")?.value;
          let allowed = false;
          if (location) {
            const destination = new URL(location, event.request.url);
            if (mainDocument && ++redirects <= 3) {
              try { allowed = importSource(destination.href).sourceId === source.sourceId; }
              catch (error) { if (!(error instanceof HttpError)) throw error; }
            } else if (!mainDocument) allowed = allowedAsset(destination, event.resourceType);
          }
          if (!allowed) {
            if (mainDocument) navigationError = new HttpError(422, "The source returned an unsafe redirect, a different listing, or too many redirects.");
            await session.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" });
            return;
          }
        }
        await session.send("Fetch.continueRequest", { requestId: event.requestId });
      } catch (error) {
        if (!closing) {
          console.error("Property import redirect validation failed", error);
          navigationError = new HttpError(502, "Unable to validate the source browser response.");
        }
      }
    });
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] });
    const response = await page.goto(source.sourceUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    if (!response) throw new HttpError(422, "The source listing did not return a page.");
    if (!response.ok()) {
      if ([401, 403, 429].includes(response.status())) nextImportAt = Date.now() + blockedImportCooldownMs;
      throw new HttpError(422,
        `The browser could not access imobiliare.ro (HTTP ${response.status()}). No retry was attempted. Use a saved HTML copy if access is blocked.`);
    }
    if (importSource(page.url()).sourceId !== source.sourceId)
      throw new HttpError(422, "The browser redirected to a different source listing.");
    const contentType = response.headers()["content-type"]?.split(";")[0].trim();
    if (!contentType || !["text/html", "application/xhtml+xml"].includes(contentType))
      throw new HttpError(422, "The source returned an unsupported page content type.");
    if (Number(response.headers()["content-length"]) > maxImportHtmlBytes)
      throw new HttpError(413, "The source HTML exceeds 2 MB.");
    await page.waitForSelector('script[type="application/ld+json"], h1', { state: "attached", timeout: 10000 });
    if (/attention required|just a moment|access denied|verify you are human/i.test(await page.title())) {
      nextImportAt = Date.now() + blockedImportCooldownMs;
      throw new HttpError(422, "The source browser session was blocked. Open the listing in your browser and use a saved HTML copy.");
    }
    const html = await page.content();
    if (Buffer.byteLength(html, "utf8") > maxImportHtmlBytes) throw new HttpError(413, "The source HTML exceeds 2 MB.");
    if (navigationError) throw navigationError;
    return html;
  } catch (error) {
    if (navigationError) throw navigationError;
    if (error instanceof HttpError) throw error;
    console.error("Property import browser failed", error);
    throw new HttpError(502, "Unable to load the listing in Playwright. Check the installed browser/display configuration or use a saved HTML copy.");
  } finally {
    closing = true;
    try { await browser?.close(); }
    finally { importing = false; }
  }
}
