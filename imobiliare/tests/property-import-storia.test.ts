import { describe, expect, it, vi } from "vitest";
import { fetchImportResource, importSource } from "../src/lib/property-import-source";
import { storiaImportProvider } from "../src/lib/property-import-provider";
import { parseStoriaImportHtml, storiaImportPhotoUrl, storiaImportSource } from "../src/lib/property-import-storia";
import { isStoriaSearchUrl } from "../src/lib/property-import-types";
import { storiaListing, storiaPhoto, storiaProperty, storiaResults, storiaSearch } from "./fixtures/storia-import";

describe("Storia public browser imports", () => {
  it("uses a provider-namespaced, case-sensitive stable identity independent of the slug and tracking", () => {
    const url = storiaListing("IUJd");
    const source = storiaImportSource(`${url}?utm_source=test#photos`);
    expect(source).toMatchObject({ sourceUrl: url, sourceId: "IUJd" });
    expect(storiaImportSource(url.replace("synthetic-property", "renamed")).listingId).toBe(source.listingId);
    expect(storiaImportSource(storiaListing("iUJd")).listingId).not.toBe(source.listingId);
    expect(storiaImportSource(storiaListing("123456")).listingId).not.toBe(importSource("https://www.imobiliare.ro/oferta/house-123456").listingId);
    for (const invalid of ["http://www.storia.ro/ro/oferta/house-IDabc", url.replace("www.storia.ro", "www.storia.ro.example.test"),
      url.replace("www.storia.ro", "user@www.storia.ro"), url.replace("www.storia.ro", "www.storia.ro:444"), storiaSearch])
      expect(() => storiaImportSource(invalid)).toThrow();
    expect(() => importSource(url)).toThrow();
    const hpr = url.replace("/ro/oferta/", "/hpr/ro/oferta/");
    expect(storiaImportSource(hpr).sourceId).toBe("hpr:IUJd");
    expect(storiaImportSource(hpr.replace("synthetic-property", "renamed")).listingId).toBe(storiaImportSource(hpr).listingId);
    expect(storiaImportSource(hpr).listingId).not.toBe(source.listingId);
  });
  it("extracts factual fields and all declared photo URLs, not contacts, descriptions or per-area prices", () => {
    const url = storiaListing("Facts");
    const second = storiaPhoto.replace("synthetic-photo", "second-photo");
    const result = parseStoriaImportHtml(storiaProperty(url, true, [storiaPhoto, second]), url);
    expect(result.draft).toMatchObject({ market: "ro", type: "House", mode: "buy", price: 250000,
      city: "Voluntari, Ilfov", zip: "077190", lat: 44.48, lng: 26.14,
      details: { rooms: 4, bathrooms: 2, usableAreaSqm: 120, yearBuilt: 2020, plotAreaSqm: 600 }, photos: [] });
    expect(result.photos).toEqual([storiaPhoto, second]);
    expect(JSON.stringify(result)).not.toContain("DO_NOT_COPY");
    expect(JSON.stringify(result)).not.toContain("DO_NOT_IMPORT");
    expect(parseStoriaImportHtml(storiaProperty(url, false), url).draft.zip).toBeUndefined();
    const rental = storiaProperty(url).replace('"name":"HOUSE","type":"SELL"', '"name":"FLAT","type":"RENT"');
    expect(parseStoriaImportHtml(rental, url).draft).toMatchObject({ type: "Condo", mode: "rent" });
  });
  it("fails closed on stale, mismatched, expired or unclassifiable listing data", () => {
    const url = storiaListing("Correct"), html = storiaProperty(url);
    expect(() => parseStoriaImportHtml(html, storiaListing("Other"))).toThrow("different source listing");
    expect(() => parseStoriaImportHtml(html.replace('"slug":"synthetic-property-IDCorrect"', '"slug":"synthetic-property-IDOther"'), url)).toThrow("does not match");
    expect(() => parseStoriaImportHtml(html.replace('"name":"HOUSE"', '"name":"UNKNOWN"'), url)).toThrow("could not be determined");
    expect(() => parseStoriaImportHtml(html.replace('"ad":{', '"ad":{"shouldShowExpiredAdPage":true,'), url)).toThrow("expired");
    expect(() => parseStoriaImportHtml("<h1>Loading</h1>", url)).toThrow("not ready");
  });
  it("imports only returned cards, deduplicates links and follows the next page without changing filters", () => {
    const first = storiaListing("First"), second = storiaListing("Second"), recommendation = storiaListing("Recommendation");
    const next = `${storiaSearch}&page=2`;
    const html = storiaResults([first, second, first], next).replace("</main>",
      `<a aria-label="Jump to next pages" href="${storiaSearch}&page=4">...</a>
       <section aria-label="Recommended"><article data-cy="search.listing.organic"><a href="${recommendation}">Other</a></article></section>
       <a href="${recommendation}">Outside results</a></main>`);
    expect(storiaImportProvider.search(html, storiaSearch)).toEqual({ listings: [first, second], nextUrl: next });
    const hpr = first.replace("/ro/oferta/", "/hpr/ro/oferta/");
    expect(storiaImportProvider.search(storiaResults([first, hpr]), storiaSearch).listings).toEqual([first, hpr]);
    expect(parseStoriaImportHtml(storiaProperty(hpr), hpr).draft).toMatchObject({ price: 250000, type: "House" });
    expect(storiaImportProvider.search(storiaResults([first], `${next}&priceMin=1`), storiaSearch).nextUrl).toBeUndefined();
    expect(storiaImportProvider.search(storiaResults([first], next.replace("voluntari", "otopeni")), storiaSearch).nextUrl).toBeUndefined();
    expect(isStoriaSearchUrl("https://www.storia.ro/ro/rezultate/vanzare/spatiu-comercial,birou/toata-romania")).toBe(true);
    expect(isStoriaSearchUrl("https://www.storia.ro/")).toBe(false);
    expect(() => storiaImportProvider.search("<title>Access denied</title>", storiaSearch)).toThrow("blocked");
  });
  it("validates the verified photo CDN on every download and redirect", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }));
    expect(await fetchImportResource(storiaPhoto, "photo", fetcher, storiaImportPhotoUrl)).toEqual(Buffer.from([1, 2, 3]));
    fetcher.mockResolvedValue(new Response(null, { status: 302, headers: { location: "https://example.test/private.png" } }));
    await expect(fetchImportResource(storiaPhoto, "photo", fetcher, storiaImportPhotoUrl)).rejects.toThrow("Only HTTPS Storia");
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const invalid of ["http://ireland.apollo.olxcdn.com/v1/files/photo/image",
      "https://ireland.apollo.olxcdn.com.example.test/v1/files/photo/image", "https://ireland.apollo.olxcdn.com/private/image"])
      expect(() => storiaImportPhotoUrl(invalid)).toThrow();
  });
});
