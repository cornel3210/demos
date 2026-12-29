import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { fetchImportResource, importPhotoUrl, importSource, maxImportHtmlBytes, parseImportHtml, romanianNumber } from "../src/lib/property-import-source";
import { transformImportedPhotos } from "../src/lib/property-import-photos";
import { imageContentType } from "../src/lib/media";

const sourceUrl = "https://www.imobiliare.ro/oferta/casa-de-vanzare-voluntari-90000001";
const imageUrl = "https://i.roamcdn.net/prop/imo/test/listing.png";
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAGklEQVR4nGN8VqHBQApgIkk1w6gG4sBwCFYAm4MBnpzLyYkAAAAASUVORK5CYII=", "base64");
function html(entity: Record<string, unknown> = {}, url = sourceUrl) {
  return `<html><head><link rel="canonical" href="${url}"><script type="application/ld+json">${JSON.stringify({
    "@type": "RealEstateListing", url, offers: { price: 275000, priceCurrency: "EUR" },
    mainEntity: {
      "@type": "House", numberOfRooms: 4, numberOfBathroomsTotal: 2,
      floorSize: { value: 123.5, unitCode: "MTK" }, yearBuilt: 2018,
      address: { streetAddress: "Strada Testului 12", addressLocality: "Voluntari", addressRegion: "Ilfov", postalCode: "077190" },
      geo: { latitude: 44.48, longitude: 26.14 },
      additionalProperty: [{ name: "Suprafa\u021b\u0103 teren", value: "1.250,5 mp" }],
      image: [imageUrl], description: "Marketing copy must not be copied.",
    }, ...entity,
  })}</script></head><body></body></html>`;
}
afterEach(() => vi.restoreAllMocks());
describe("property import source parsing and retrieval", () => {
  it("normalizes source identity across slugs, hosts and tracking without accepting arbitrary hosts", () => {
    const identity = importSource(`${sourceUrl}?tracking=x`);
    expect(identity.sourceUrl).toBe(sourceUrl);
    expect(importSource("https://imobiliare.ro/oferta/casa-renamed-90000001/").listingId).toBe(identity.listingId);
    expect(importSource(sourceUrl.replace("90000001", "90000002")).listingId).not.toBe(identity.listingId);
    for (const url of ["http://www.imobiliare.ro/oferta/casa-1", "https://www.imobiliare.ro.evil.test/oferta/casa-1",
      "https://admin:secret@imobiliare.ro/oferta/casa-1", "https://imobiliare.ro:8080/oferta/casa-1",
      "https://127.0.0.1/oferta/casa-1", "https://www.imobiliare.ro/api/private", "not a url"]) {
      expect(() => importSource(url)).toThrow();
    }
    expect(() => importPhotoUrl("https://127.0.0.1/photo.png")).toThrow();
    expect(() => importPhotoUrl("https://i.roamcdn.net/other/photo.png")).toThrow();
    expect(() => importPhotoUrl("https://i.roamcdn.net.evil.test/prop/imo/photo.png")).toThrow();
  });
  it("reads Romanian numbers without treating units or negotiable prices as facts", () => {
    for (const [value, expected] of [["1.250,5 mp", 1250.5], ["275.000 EUR", 275000], ["1 234,75", 1234.75], ["123.5", 123.5], [44.48, 44.48]] as const)
      expect(romanianNumber(value)).toBe(expected);
    for (const value of ["negociabil", "200 EUR/mp", "500 USD", "12,34,56", Infinity, null]) expect(romanianNumber(value)).toBeUndefined();
  });
  it("keeps house plot and interior areas separate and never copies marketing text", () => {
    const result = parseImportHtml(html(), sourceUrl);
    expect(result.draft).toMatchObject({
      market: "ro", type: "House", mode: "buy", price: 275000, zip: "077190",
      details: { rooms: 4, bathrooms: 2, usableAreaSqm: 123.5, plotAreaSqm: 1250.5, yearBuilt: 2018 },
      terms: { vat: { status: "unknown", rate: null } }, photos: [],
    });
    expect(result.draft).not.toHaveProperty("description");
    expect(result.photos).toEqual([imageUrl]);
    expect(result.missing).toEqual(["Description"]);
  });
  it("reads labelled facts without executing HTML and leaves missing facts for review", () => {
    const saved = `<dl><dt>Suprafa\u021b\u0103 util\u0103:</dt><dd>120 mp</dd><dt>Suprafa\u021b\u0103 teren:</dt><dd>600 mp</dd>
      <dt>Nr. camere:</dt><dd>4</dd></dl><script>throw new Error('must never execute')</script>`;
    const result = parseImportHtml(saved, sourceUrl);
    expect(result.draft.details).toMatchObject({ usableAreaSqm: 120, plotAreaSqm: 600, rooms: 4 });
    expect(result.draft.price).toBeUndefined();
    expect(result.missing).toEqual(expect.arrayContaining(["Price", "Postal code", "Latitude", "Photos", "Description", "Bathrooms"]));
    expect(result.draft.details.bathrooms).toBeUndefined();
  });
  it("resolves the live-style listing graph without confusing agency or organization data with the property", () => {
    const url = "https://www.imobiliare.ro/oferta/apartament-de-vanzare-bucuresti-90000007";
    const ref = (id: string) => ({ "@id": `urn:import:${id}` });
    const photos = Array.from({ length: 10 }, (_, index) => `${imageUrl}?listing-photo=${index}`);
    const graph = [
      { "@type": "Organization", address: { addressLocality: "Wrong organization city" }, image: `${imageUrl}?organization`, geo: { latitude: 45, longitude: 25 } },
      { "@type": "Place", ...ref("place"), address: ref("address"), containsPlace: ref("accommodation") },
      { "@type": "Accommodation", ...ref("accommodation"), address: ref("address"), floorSize: 63, numberOfBathroomsTotal: "1", numberOfBedrooms: 2 },
      { "@type": "PostalAddress", ...ref("agency-address"), streetAddress: "Wrong agency street", postalCode: "999999" },
      { "@type": "PostalAddress", ...ref("address"), streetAddress: "Strada Exemplului 12", addressLocality: "Bucuresti", addressRegion: "Sector 1" },
      { "@type": "Offer", ...ref("offer"), availableAtOrFrom: ref("place"), offeredBy: ref("agency-address"),
        priceSpecification: { "@type": "PriceSpecification", price: 125000, priceCurrency: "EUR", valueAddedTaxIncluded: true } },
      { "@type": "Product", ...ref("product"), offers: ref("offer"), image: photos.map((_, index) => ref(`photo-${index}`)), description: "Do not copy this description." },
      ...photos.map((contentUrl, index) => ({ "@type": "ImageObject", ...ref(`photo-${index}`), contentUrl })),
      { "@type": "RealEstateListing", url: sourceUrl, mainEntity: { address: { addressLocality: "Wrong listing city" } } },
      { "@type": "RealEstateListing", "@id": url, url, mainEntity: ref("product") },
    ];
    const saved = `<script type="application/ld+json">${JSON.stringify({ "@graph": graph })}</script>
      <div><dd>3</dd><dt>Nr. cam.</dt></div><div><dd>1974 (Finalizată)</dd><dt>An constr.</dt></div>
      <div><dt>Suprafață utilă totală</dt><dd>63 mp</dd></div><div><dt>Nr. băi</dt><dd>1</dd></div>`;
    const result = parseImportHtml(saved, url);
    expect(result.draft).toMatchObject({
      type: "Condo", mode: "buy", price: 125000, address: "Strada Exemplului 12", city: "Bucuresti, Sector 1",
      details: { rooms: 3, bathrooms: 1, usableAreaSqm: 63, yearBuilt: 1974 },
    });
    expect(result.photos).toEqual(photos);
    expect(result.draft).not.toHaveProperty("description");
    expect(result.draft.lat).toBeUndefined();
    expect(result.draft.lng).toBeUndefined();
    expect(result.draft.zip).toBeUndefined();
    expect(result.draft.details).not.toHaveProperty("bedrooms");
  });
  it("handles cyclic or missing graph references without inventing property facts", () => {
    const saved = `<script type="application/ld+json">${JSON.stringify({ "@graph": [
      { "@type": "RealEstateListing", url: sourceUrl, mainEntity: { "@id": "urn:product" } },
      { "@type": "Product", "@id": "urn:product", offers: { "@id": "urn:offer" }, image: [{ "@id": "urn:missing-image" }] },
      { "@type": "Offer", "@id": "urn:offer", availableAtOrFrom: { "@id": "urn:place" },
        priceSpecification: { price: 200, priceCurrency: "EUR", unitCode: "MTK" } },
      { "@type": "Place", "@id": "urn:place", containsPlace: { "@id": "urn:place" } },
    ] })}</script>`;
    const result = parseImportHtml(saved, sourceUrl);
    expect(result.draft.details).toEqual({});
    expect(result.draft.price).toBeUndefined();
    expect(result.photos).toEqual([]);
    expect(result.missing).toEqual(expect.arrayContaining(["Price", "Street address", "Photos"]));
  });
  it("imports land without residential fields and supports other source categories", () => {
    const landUrl = "https://www.imobiliare.ro/oferta/teren-agricol-de-vanzare-platonesti-90000003";
    const result = parseImportHtml(html({}, landUrl), landUrl);
    expect(result.draft.type).toBe("Land");
    expect(result.draft.details).toEqual({ areaSqm: 1250.5, use: "agricultural" });
    for (const [name, type] of [["garsoniera", "Studio"], ["apartament", "Condo"], ["spatiu-birouri", "Office"],
      ["spatiu-comercial", "Commercial"], ["hala-industriala", "Industrial"], ["casa-insiruita", "Townhouse"]] as const) {
      const url = `https://www.imobiliare.ro/oferta/${name}-de-inchiriat-bucuresti-90000004`;
      expect(parseImportHtml(html({}, url), url).draft).toMatchObject({ type, mode: "rent" });
    }
  });
  it("does not relabel foreign currency or per-area prices as total EUR prices", () => {
    for (const offers of [{ price: 500000, priceCurrency: "RON" }, { price: 500000, priceCurrency: "USD" },
      { price: 200, priceCurrency: "EUR", priceSpecification: { referenceQuantity: { unitCode: "MTK" } } }, { price: 200 }]) {
      expect(parseImportHtml(html({ offers }), sourceUrl).draft.price).toBeUndefined();
    }
    expect(() => parseImportHtml(html({}, sourceUrl.replace("90000001", "90000002")), sourceUrl)).toThrow("different source listing");
    expect(() => parseImportHtml("x".repeat(maxImportHtmlBytes + 1), sourceUrl)).toThrow("2 MB");
  });
  it("reports invalid structured data, rejects unknown types and validates extracted numeric ranges", () => {
    const result = parseImportHtml('<script type="application/ld+json">{bad}</script>' + html({
      mainEntity: { numberOfRooms: 9999, numberOfBathroomsTotal: -2 },
    }), sourceUrl);
    expect(result.draft.details).toEqual({});
    expect(result.warnings.join(" ")).toContain("structured data");
    expect(result.warnings.join(" ")).toContain("supported range");
    expect(() => parseImportHtml("", "https://www.imobiliare.ro/oferta/unknown-de-vanzare-90000001")).toThrow("property type");
  });
  it("deduplicates source photos, discloses the 12-photo limit and excludes unsupported hosts", () => {
    const photos = Array.from({ length: 14 }, (_, i) => `${imageUrl}?photo=${i}`);
    const result = parseImportHtml(html({ image: [...photos, photos[0], "https://private.example.test/image.png"] }), sourceUrl);
    expect(result.photos).toHaveLength(12);
    expect(result.photoCount).toBe(15);
    expect(result.warnings.join(" ")).toContain("first 12");
    expect(result.warnings.join(" ")).toContain("unsupported host");
  });
  it("surfaces 403, blocks unsafe redirects and bounds streamed responses", async () => {
    const blocked = vi.fn<typeof fetch>().mockResolvedValue(new Response("blocked", { status: 403 }));
    await expect(fetchImportResource(sourceUrl, "page", blocked)).rejects.toThrow("HTTP 403");
    const redirect = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 302, headers: { location: "http://127.0.0.1/private" } }));
    await expect(fetchImportResource(sourceUrl, "page", redirect)).rejects.toThrow();
    expect(redirect).toHaveBeenCalledTimes(1);
    const wrongListing = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 302, headers: { location: sourceUrl.replace("90000001", "90000002") } }));
    await expect(fetchImportResource(sourceUrl, "page", wrongListing)).rejects.toThrow("different listing");
    const oversize = vi.fn<typeof fetch>().mockResolvedValue(new Response("x".repeat(maxImportHtmlBytes + 1), { headers: { "content-type": "text/html" } }));
    await expect(fetchImportResource(sourceUrl, "page", oversize)).rejects.toThrow("size limit");
    const wrongType = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { headers: { "content-type": "application/json" } }));
    await expect(fetchImportResource(sourceUrl, "page", wrongType)).rejects.toThrow("content type");
  });
  it("retrieves a validated source and reports network, redirect-loop and photo-block failures", async () => {
    const ok = vi.fn<typeof fetch>().mockResolvedValue(new Response(html(), { headers: { "content-type": "text/html; charset=utf-8" } }));
    expect((await fetchImportResource(sourceUrl, "page", ok)).toString()).toBe(html());
    expect(ok.mock.calls[0][1]).toMatchObject({ redirect: "manual", signal: expect.any(AbortSignal) });
    const failing = vi.fn<typeof fetch>().mockRejectedValue(new Error("network down"));
    await expect(fetchImportResource(sourceUrl, "page", failing)).rejects.toThrow("Unable to retrieve");
    const loop = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 302, headers: { location: sourceUrl } }));
    await expect(fetchImportResource(sourceUrl, "page", loop)).rejects.toThrow("too many redirects");
    expect(loop).toHaveBeenCalledTimes(4);
    await expect(fetchImportResource(imageUrl, "photo", vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 403 })))).rejects.toThrow("source photo blocked");
  });
});
describe("external photo transformer", () => {
  it.runIf(existsSync(resolve(process.env.HOMEATLAS_IMAGE_TRANSFORM_SCRIPT || "..\\imagetranform\\transform.py")))("uses the actual tool to produce perspective-tilted RGBA PNGs for every image", async () => {
    const transformed = await transformImportedPhotos([image, image]);
    expect(transformed).toHaveLength(2);
    for (const result of transformed) {
      expect(imageContentType(result)).toBe("image/png");
      expect(result.equals(image)).toBe(false);
      expect(result[25]).toBe(6);
      expect([result.readUInt32BE(16), result.readUInt32BE(20)]).not.toEqual([16, 12]);
      expect(result).toEqual(transformed[0]);
    }
  }, 30000);
  it("rejects invalid files and propagates transformer failure without returning originals", async () => {
    await expect(transformImportedPhotos([Buffer.from("<html>not an image</html>")])).rejects.toThrow("JPG, PNG or WebP");
    const prior = process.env.HOMEATLAS_IMAGE_TRANSFORM_PYTHON;
    process.env.HOMEATLAS_IMAGE_TRANSFORM_PYTHON = "homeatlas-nonexistent-python-executable";
    vi.spyOn(console, "error").mockImplementation(() => {});
    try { await expect(transformImportedPhotos([image])).rejects.toThrow("No original photos were imported"); }
    finally {
      if (prior === undefined) delete process.env.HOMEATLAS_IMAGE_TRANSFORM_PYTHON;
      else process.env.HOMEATLAS_IMAGE_TRANSFORM_PYTHON = prior;
    }
  });
  it("rejects oversized dimensions before the transformer runs", async () => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(100000, 0); ihdr.writeUInt32BE(100000, 4); ihdr[8] = 8; ihdr[9] = 2;
    const crc = (bytes: Buffer) => {
      let value = 0xffffffff;
      for (const byte of bytes) {
        value ^= byte;
        for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
      }
      return (value ^ 0xffffffff) >>> 0;
    };
    const chunk = (kind: string, value: Buffer) => {
      const payload = Buffer.concat([Buffer.from(kind), value]);
      const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
      size.writeUInt32BE(value.length); checksum.writeUInt32BE(crc(payload));
      return Buffer.concat([size, payload, checksum]);
    };
    const huge = Buffer.concat([image.subarray(0, 8), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.alloc(1))), chunk("IEND", Buffer.alloc(0))]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(transformImportedPhotos([huge])).rejects.toThrow("No original photos were imported");
  });
});
