import { load } from "cheerio";
import { HttpError } from "./http";
import { importSource, maxImportHtmlBytes } from "./property-import-source";
import { isPropertySearchUrl } from "./property-import-types";

export function parseImportSearch(html: string, searchUrl: string, options: {
  isSearchUrl: typeof isPropertySearchUrl; source: typeof importSource; listingPath: string | RegExp;
  selector: string; strictPageStep: boolean; name: string;
} = {
  isSearchUrl: isPropertySearchUrl, source: importSource, listingPath: "/oferta/",
  selector: "main a[href]", strictPageStep: false, name: "imobiliare.ro",
}) {
  if (!options.isSearchUrl(searchUrl)) throw new HttpError(422, `Open a ${options.name} search-results page in the property browser first.`);
  if (Buffer.byteLength(html) > maxImportHtmlBytes) throw new HttpError(413, "The source HTML exceeds 2 MB.");
  const $ = load(html);
  if (/attention required|just a moment|access denied|verify you are human|captcha/i.test($("title").text()))
    throw new HttpError(422, "Source access is blocked. The import is paused; no retry was attempted.");
  const current = new URL(searchUrl);
  const canonical = $('link[rel="canonical"]').attr("href");
  if (canonical && (!options.isSearchUrl(new URL(canonical, searchUrl).href) ||
      new URL(canonical, searchUrl).pathname.replace(/\/$/, "") !== current.pathname.replace(/\/$/, "")))
    throw new HttpError(422, "Search results are not ready. Wait for the selected search to finish loading.");
  const listings = new Map<string, string>();
  const isListingPath = (path: string) => typeof options.listingPath === "string"
    ? path.startsWith(options.listingPath) : options.listingPath.test(path);
  const add = (value: string) => {
    const href = new URL(value, searchUrl);
    if (isListingPath(href.pathname)) {
      const source = options.source(href.href);
      listings.set(source.sourceId, source.sourceUrl);
    }
  };
  const structuredLists: string[][] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!value || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    const types = Array.isArray(object["@type"]) ? object["@type"] : [object["@type"]];
    if (types.includes("ItemList") && Array.isArray(object.itemListElement)) {
      const urls: string[] = [];
      for (const element of object.itemListElement) {
        const entry = typeof element === "object" && element ? element as Record<string, unknown> : {};
        const item = typeof entry.item === "object" && entry.item ? entry.item as Record<string, unknown> : {};
        const url = typeof entry.item === "string" ? entry.item : item.url ?? item["@id"] ?? entry.url;
        if (typeof url === "string" && isListingPath(new URL(url, searchUrl).pathname)) urls.push(url);
      }
      if (urls.length) structuredLists.push(urls);
    }
    Object.values(object).forEach(walk);
  };
  $('script[type="application/ld+json"]').each((_, node) => {
    let value: unknown;
    try { value = JSON.parse($(node).text()); }
    catch { throw new HttpError(422, "The search page contains unreadable structured results. Wait for it to finish loading."); }
    walk(value);
  });
  if (structuredLists.length > 1 && new Set(structuredLists.map(urls =>
    JSON.stringify([...new Set(urls.map(url => options.source(new URL(url, searchUrl).href).sourceId))].sort()))).size > 1)
    throw new HttpError(422, "The page contains multiple different property result lists. Narrow the search before importing.");
  if (structuredLists.length) structuredLists[0].forEach(add);
  else $(options.selector).each((_, node) => {
    const container = $(node).closest('section, aside, [role="complementary"]');
    const label = `${container.attr("aria-label") ?? ""} ${container.children("h2, h3").text()}`;
    if (container.is('aside, [role="complementary"]') || /recomand|similare|related|recommended/i.test(label)) return;
    add($(node).attr("href")!);
  });
  if (!listings.size && !/niciun anun|nu (?:am |s-au )?g[aă]sit|0\s+(?:de\s+)?anun/i.test($("main").text()))
    throw new HttpError(422, "No readable search results were found. Finish loading the results in the property browser before importing.");
  if (listings.size > 1000) throw new HttpError(422, "This search page contains too many listing links. Use a narrower search.");
  const paginationKeys = new Set(["pagina", "page", "p"]);
  const pageNumber = Number([...current.searchParams].find(([key]) => paginationKeys.has(key))?.[1] ?? 1);
  let nextUrl: string | undefined;
  $('a[href], link[rel="next"]').each((_, node) => {
    const link = $(node);
    const href = new URL(link.attr("href")!, searchUrl);
    const next = link.attr("rel")?.split(/\s+/).includes("next") ||
      /urm[aă]toar|next/i.test(link.attr("aria-label") ?? "") || link.text().trim() === String(pageNumber + 1);
    if (!next || !options.isSearchUrl(href.href) || href.pathname !== current.pathname) return;
    if (options.strictPageStep && Number(href.searchParams.get("page")) !== pageNumber + 1) return;
    const filters = (url: URL) => JSON.stringify([...url.searchParams].filter(([key]) => !paginationKeys.has(key)).sort());
    if (filters(href) !== filters(current) || href.href === current.href) return;
    if (nextUrl && nextUrl !== href.href) throw new HttpError(422, "The next search page is ambiguous. Import the next results page manually.");
    nextUrl = href.href;
  });
  return { listings: [...listings.values()], nextUrl };
}
