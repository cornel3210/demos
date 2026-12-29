import { load } from "cheerio";
import { HttpError } from "./http";
import type { PropertyType } from "./property-model";
import { importListingId, maxImportHtmlBytes, parsePropertyImportHtml, romanianNumber } from "./property-import-source";

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function storiaImportSource(value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new HttpError(400, "Enter an individual Storia listing URL."); }
  const match = /^\/(hpr\/)?ro\/oferta\/[a-zA-Z0-9-]+-ID([a-zA-Z0-9]{1,15})\/?$/.exec(url.pathname);
  if (value.length > 1024 || url.protocol !== "https:" || !["storia.ro", "www.storia.ro"].includes(url.hostname) ||
      url.username || url.password || url.port || !match)
    throw new HttpError(400, "Use an HTTPS storia.ro/ro/oferta/...-ID... listing URL, without credentials or a custom port.");
  return {
    sourceId: `${match[1] ? "hpr:" : ""}${match[2]}`, sourceUrl: `https://www.storia.ro${url.pathname.replace(/\/$/, "")}`,
    listingId: importListingId(`https://www.storia.ro/${match[1] ?? ""}ro/oferta/ID${match[2]}`),
  };
}

export function storiaImportPhotoUrl(value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new HttpError(400, "The Storia listing contains an unsupported photo URL."); }
  if (value.length > 4096 || url.protocol !== "https:" || url.username || url.password || url.port ||
      url.hostname !== "ireland.apollo.olxcdn.com" || !/^\/v1\/files\/[^/]+\/image(?:;|$)/.test(url.pathname))
    throw new HttpError(400, "Only HTTPS Storia listing photos on ireland.apollo.olxcdn.com/v1/files/ can be imported. Upload other photos in the review form.");
  url.hash = "";
  return url.href;
}

export function parseStoriaImportHtml(html: string, value: string) {
  const source = storiaImportSource(value);
  if (Buffer.byteLength(html) > maxImportHtmlBytes) throw new HttpError(413, "The source HTML exceeds 2 MB.");
  const $ = load(html);
  for (const reference of [$('link[rel="canonical"]').attr("href"), $('meta[property="og:url"]').attr("content")]) {
    if (reference && storiaImportSource(new URL(reference, source.sourceUrl).href).listingId !== source.listingId)
      throw new HttpError(422, "The Storia page belongs to a different source listing.");
  }
  let data: unknown;
  try { data = JSON.parse($("#__NEXT_DATA__").text()); }
  catch { throw new HttpError(422, "The Storia listing data is not ready or could not be read. Finish opening the listing before importing."); }
  const ad = object(object(object(data)?.props)?.pageProps)?.ad;
  const advert = object(ad);
  const listingPath = new URL(source.sourceUrl).pathname.startsWith("/hpr/") ? "/hpr/ro/oferta/" : "/ro/oferta/";
  if (!advert || typeof advert.slug !== "string" ||
      storiaImportSource(`https://www.storia.ro${listingPath}${advert.slug}`).listingId !== source.listingId)
    throw new HttpError(422, "The Storia listing data does not match the selected property.");
  if (advert.shouldShowExpiredAdPage === true) throw new HttpError(422, "This Storia listing has expired.");
  if (typeof advert.url === "string" && storiaImportSource(advert.url).listingId !== source.listingId)
    throw new HttpError(422, "The Storia listing URL does not match the selected property.");

  const nodes: Record<string, unknown>[] = [];
  const collect = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(collect); return; }
    const node = object(value);
    if (node) { nodes.push(node); collect(node["@graph"]); }
  };
  $('script[type="application/ld+json"]').each((_, node) => {
    try { collect(JSON.parse($(node).text())); }
    catch { throw new HttpError(422, "The Storia structured listing data could not be read."); }
  });
  const entity = nodes.find(node => {
    const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
    if (!types.some(type => ["Product", "Apartment", "House", "Land", "RealEstateListing"].includes(String(type))) ||
        typeof node.url !== "string") return false;
    try { return storiaImportSource(node.url).listingId === source.listingId; }
    catch (error) { if (!(error instanceof HttpError)) throw error; return false; }
  }) ?? {};
  const category = object(advert.adCategory);
  const target = object(advert.target);
  const types: Record<string, PropertyType> = {
    FLAT: "Condo", HOUSE: "House", TERRAIN: "Land", PLOT: "Land",
    COMMERCIAL_PROPERTY: "Commercial", OFFICE: "Office", HALL: "Industrial", WAREHOUSE: "Industrial",
    apartament: "Condo", garsoniera: "Studio", garsoniere: "Studio", casa: "House", teren: "Land",
    "spatiu-comercial": "Commercial", birou: "Office", "depozite-hale": "Industrial",
  };
  const type = types[String(target?.ProperType)] ?? types[String(category?.name)];
  const purpose = category?.type ?? target?.OfferType;
  const mode = purpose === "SELL" || purpose === "vanzare" ? "buy" :
    purpose === "RENT" || purpose === "inchiriere" ? "rent" : undefined;
  if (!type || !mode) throw new HttpError(422, "The Storia property type or sale/rental purpose could not be determined. No facts were invented.");
  const attributes = object(advert.attributes) ?? {};
  const characteristics = Array.isArray(advert.characteristics) ? advert.characteristics.map(object).filter(item => item !== undefined) : [];
  const fact = (key: string) => characteristics.find(item => item.key === key);
  const total = fact("price");
  const offer = object(entity.offers);
  const images = Array.isArray(advert.images) ? advert.images.map(image => object(image)?.large).filter(url => typeof url === "string") : entity.image;
  const location = object(advert.location);
  const structured = {
    "@type": "RealEstateListing", url: source.sourceUrl,
    offers: { price: total?.value ?? offer?.price, priceCurrency: total?.currency ?? offer?.priceCurrency },
    mainEntity: {
      "@type": "Residence", address: entity.address, geo: entity.geo ?? location?.coordinates,
      numberOfRooms: romanianNumber(fact("rooms_num")?.value ?? attributes.rooms_num ?? entity.numberOfRooms),
      numberOfBathroomsTotal: entity.numberOfBathroomsTotal,
      yearBuilt: romanianNumber(fact("build_year")?.value ?? attributes.build_year),
      image: images,
      additionalProperty: [
        ...(Array.isArray(entity.additionalProperty) ? entity.additionalProperty : []),
        { name: type === "Land" ? "Suprafata teren" : "Suprafata utila", value: fact("m")?.value ?? attributes.m },
      ],
    },
  };
  // Pass only factual listing fields to the shared parser, never contact data or marketing copy.
  return parsePropertyImportHtml(`<script type="application/ld+json">${JSON.stringify(structured).replace(/</g, "\\u003c")}</script>`,
    source.sourceUrl, { source: storiaImportSource, photoUrl: storiaImportPhotoUrl, classification: { type, mode } });
}
