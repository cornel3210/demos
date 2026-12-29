import { createHash } from "node:crypto";
import { load } from "cheerio";
import { defaultTerms, fieldsFor, propertyFields, type PropertyType } from "./property-model";
import type { PropertyImportDraft } from "./property-import-types";
import { HttpError } from "./http";
import { maxImageBytes } from "./media-files";

export const maxImportHtmlBytes = 2 * 1024 * 1024;
export function importListingId(identity: string) {
  const hash = createHash("sha1").update(Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex")).update(identity).digest();
  hash[6] = (hash[6] & 15) | 80;
  hash[8] = (hash[8] & 63) | 128;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export function importSource(value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new HttpError(400, "Enter an individual imobiliare.ro listing URL."); }
  const match = /^\/oferta\/[a-zA-Z0-9-]+-([1-9]\d{0,14})\/?$/.exec(url.pathname);
  if (value.length > 1024 || url.protocol !== "https:" || !["imobiliare.ro", "www.imobiliare.ro"].includes(url.hostname) ||
      url.username || url.password || url.port || !match) {
    throw new HttpError(400, "Use an HTTPS imobiliare.ro/oferta/... listing URL, without credentials or a custom port.");
  }
  const sourceId = match[1];
  return {
    sourceId, sourceUrl: `https://www.imobiliare.ro${url.pathname.replace(/\/$/, "")}`,
    listingId: importListingId(`https://www.imobiliare.ro/oferta/${sourceId}`),
  };
}
export function importPhotoUrl(value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new HttpError(400, "The listing contains an unsupported photo URL."); }
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      url.hostname !== "i.roamcdn.net" || !url.pathname.startsWith("/prop/imo/")) {
    throw new HttpError(400, "Only HTTPS listing photos on i.roamcdn.net/prop/imo/ can be imported. Upload other photos in the review form.");
  }
  url.hash = "";
  return url.href;
}
export async function fetchImportResource(value: string, kind: "page" | "photo", fetcher: typeof fetch = fetch, photoUrl = importPhotoUrl) {
  let url = kind === "page" ? importSource(value).sourceUrl : photoUrl(value);
  const identity = kind === "page" ? importSource(url).sourceId : null;
  try {
    for (let redirects = 0; redirects <= 3; redirects++) {
      const response = await fetcher(url, {
        headers: { "User-Agent": "HomeAtlas-ListingImporter/1.0", Accept: kind === "page" ? "text/html" : "image/jpeg,image/png,image/webp" },
        signal: AbortSignal.timeout(15000), redirect: "manual",
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get("location");
        if (!location || redirects === 3) throw new HttpError(422, "The source returned too many redirects or a redirect without a destination.");
        const next = new URL(location, url).href;
        if (kind === "page") {
          const source = importSource(next);
          if (source.sourceId !== identity) throw new HttpError(422, "The source redirected to a different listing.");
          url = source.sourceUrl;
        } else url = photoUrl(next);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 403 || response.status === 401)
          throw new HttpError(422, kind === "page"
            ? `imobiliare.ro blocked access (HTTP ${response.status}). Save the listing page as HTML in your browser and choose that file below.`
            : `A source photo blocked access (HTTP ${response.status}). Upload an authorized copy in the review form instead.`);
        throw new HttpError(422, `The source ${kind} could not be downloaded (HTTP ${response.status}).`);
      }
      const contentType = response.headers.get("content-type")?.split(";")[0].trim();
      const supported = kind === "page" ? ["text/html", "application/xhtml+xml"] : ["image/jpeg", "image/png", "image/webp"];
      if (!contentType || !supported.includes(contentType)) {
        await response.body?.cancel();
        throw new HttpError(422, `The source returned an unsupported ${kind} content type.`);
      }
      const limit = kind === "page" ? maxImportHtmlBytes : maxImageBytes;
      if (Number(response.headers.get("content-length")) > limit) {
        await response.body?.cancel();
        throw new HttpError(413, `The source ${kind} exceeds the import size limit.`);
      }
      const reader = response.body?.getReader();
      if (!reader) throw new HttpError(422, `The source ${kind} was empty.`);
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          total += chunk.byteLength;
          if (total > limit) {
            await reader.cancel();
            throw new HttpError(413, `The source ${kind} exceeds the import size limit.`);
          }
          chunks.push(chunk);
        }
      } finally { reader.releaseLock(); }
      if (!total) throw new HttpError(422, `The source ${kind} was empty.`);
      return Buffer.concat(chunks);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `Unable to retrieve the source ${kind}. Check connectivity or use a saved copy.`);
  }
  throw new HttpError(422, "The source could not be downloaded.");
}
const normalized = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f.]/g, "")
  .toLowerCase().replace(/[:\s]+/g, " ").trim();
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
export function romanianNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const match = /^\s*([+-]?\d[\d., \u00a0]*)(?:\s*(?:mp|m2|m²|metri patrati|eur|euro|€|camere|bai|ani))?\s*$/i.exec(value);
  if (!match) return undefined;
  let number = match[1].replace(/[ \u00a0]/g, "");
  if (number.includes(",")) {
    if (!/^[+-]?\d{1,3}(?:\.\d{3})*,\d+$/.test(number) && !/^[+-]?\d+,\d+$/.test(number)) return undefined;
    number = number.replace(/\./g, "").replace(",", ".");
  } else if (/^[+-]?\d{1,3}(?:\.\d{3})+$/.test(number)) number = number.replace(/\./g, "");
  else if (!/^[+-]?\d+(?:\.\d+)?$/.test(number)) return undefined;
  const result = Number(number);
  return Number.isFinite(result) ? result : undefined;
}
const labels: Record<string, string> = {
  "suprafata utila": "usableAreaSqm", "suprafata utila totala": "usableAreaSqm", "sup utila": "usableAreaSqm",
  "suprafata construita": "builtAreaSqm",
  "suprafata construita desfasurata": "builtAreaSqm", "suprafata teren": "plotAreaSqm",
  "suprafata terenului": "plotAreaSqm", "suprafata totala teren": "plotAreaSqm",
  "nr camere": "rooms", "nr cam": "rooms", "numar camere": "rooms", "numar de camere": "rooms", camere: "rooms",
  "nr bai": "bathrooms", "numar bai": "bathrooms", "numar de bai": "bathrooms", bai: "bathrooms",
  "an constructie": "yearBuilt", "an constr": "yearBuilt", "anul constructiei": "yearBuilt", "an constructiei": "yearBuilt",
  "nr parcari": "parkingSpaces", "locuri de parcare": "parkingSpaces",
  "front stradal": "frontageM", "deschidere la strada": "frontageM",
};
export function parseImportHtml(value: string, sourceValue: string) {
  return parsePropertyImportHtml(value, sourceValue, { source: importSource, photoUrl: importPhotoUrl });
}
export function parsePropertyImportHtml(value: string, sourceValue: string, options: {
  source: typeof importSource; photoUrl: typeof importPhotoUrl;
  classification?: { type: PropertyType; mode: PropertyImportDraft["mode"] };
}) {
  const source = options.source(sourceValue);
  if (Buffer.byteLength(value, "utf8") > maxImportHtmlBytes) throw new HttpError(413, "The saved HTML exceeds 2 MB.");
  const $ = load(value);
  for (const reference of [$('link[rel="canonical"]').attr("href"), $('meta[property="og:url"]').attr("content")]) {
    if (reference && options.source(new URL(reference, source.sourceUrl).href).sourceId !== source.sourceId)
      throw new HttpError(400, "The saved HTML belongs to a different source listing.");
  }
  const warnings: string[] = [];
  const nodes: Record<string, unknown>[] = [];
  function collect(value: unknown) {
    if (Array.isArray(value)) { value.forEach(collect); return; }
    const node = object(value);
    if (!node) return;
    nodes.push(node);
    collect(node["@graph"]);
  }
  $('script[type="application/ld+json"]').each((_, script) => {
    try { collect(JSON.parse($(script).text())); }
    catch { warnings.push("Some structured data could not be read. Review the extracted facts carefully."); }
  });
  const byId = new Map(nodes.filter(node => text(node["@id"])).map(node => [String(node["@id"]), node]));
  const linked = (value: unknown) => {
    const node = object(Array.isArray(value) ? value[0] : value);
    if (!node) return undefined;
    const target = byId.get(String(node["@id"]));
    return target ? { ...target, ...node } : node;
  };
  const hasType = (node: Record<string, unknown>, type: string) =>
    (Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]])
      .some(value => typeof value === "string" && value.replace(/^https?:\/\/schema.org\//, "") === type);
  const matchesSource = (node: Record<string, unknown>) => {
    try { return options.source(text(node.url) ?? text(node["@id"]) ?? "").sourceId === source.sourceId; }
    catch (error) { if (!(error instanceof HttpError)) throw error; return false; }
  };
  const allowedTypes = ["RealEstateListing", "House", "SingleFamilyResidence", "Apartment", "Residence", "Product", "Land", "Accommodation", "Place"];
  const entity = nodes.find(node => hasType(node, "RealEstateListing") && matchesSource(node)) ??
    allowedTypes.map(type => nodes.find(node => hasType(node, type) && (!text(node.url) || matchesSource(node)))).find(Boolean) ?? {};
  const subject = linked(entity.mainEntity) ?? linked(entity.about) ?? linked(linked(entity.offers)?.itemOffered) ?? entity;
  const offer = linked(entity.offers) ?? linked(subject.offers) ?? {};
  const place = linked(offer.availableAtOrFrom);
  const property = linked(place?.containsPlace) ?? linked(offer.itemOffered) ?? subject;
  const path = normalized(new URL(source.sourceUrl).pathname.slice("/oferta/".length));
  let type: PropertyType;
  if (options.classification) type = options.classification.type;
  else if (/^garsonier/.test(path)) type = "Studio";
  else if (/^apartament/.test(path)) type = "Condo";
  else if (/^(?:casa-insiruita|case-insiruite)/.test(path)) type = "Townhouse";
  else if (/^(?:casa|case-|vila|vile-)/.test(path)) type = "House";
  else if (/^teren/.test(path)) type = "Land";
  else if (/^(?:spatiu-)?birou/.test(path)) type = "Office";
  else if (/^(?:spatiu-industrial|industrial|hala|hale-|depozit)/.test(path)) type = "Industrial";
  else if (/^(?:spatiu-)?comercial/.test(path)) type = "Commercial";
  else throw new HttpError(422, "The property type could not be determined from this source URL.");
  const mode = options.classification?.mode ?? (/de-vanzare/.test(path) ? "buy" : /de-inchiriat|de-inchiriere/.test(path) ? "rent" : undefined);
  if (!mode) throw new HttpError(422, "The sale or rental purpose could not be determined from this source URL.");
  const rawDetails: Record<string, unknown> = {};
  const facts = new Map<string, string>();
  const setFact = (name: unknown, value: unknown) => {
    if (typeof name !== "string" || (typeof value !== "string" && typeof value !== "number")) return;
    const key = normalized(name);
    const fact = String(value).trim();
    if (fact && !facts.has(key)) facts.set(key, fact);
    const field = labels[key];
    if (field && rawDetails[field] === undefined) {
      const year = field === "yearBuilt" ? /^(\d{4})\s*\([^)]*\)$/.exec(fact)?.[1] : undefined;
      const number = romanianNumber(year ?? fact);
      if (number !== undefined) rawDetails[field] = number;
      else warnings.push(`Review the source value for ${field}; it could not be read as a number.`);
    }
  };
  for (const node of [entity, subject, property]) {
    const properties = Array.isArray(node.additionalProperty) ? node.additionalProperty : [node.additionalProperty];
    for (const item of properties) { const fact = object(item); if (fact) setFact(fact.name, fact.value); }
  }
  $("dt,th,span,strong,label").each((_, element) => {
    const label = $(element).text().trim();
    const key = normalized(label);
    if (!labels[key] && !["pret", "suprafata", "tip teren", "clasificare teren", "utilizare teren", "cod postal", "adresa", "localitate", "zona"].includes(key)) return;
    const definition = $(element).is("dt");
    const parentElement = $(element).parent();
    const preceding = definition && parentElement.children("dt").length === 1 && parentElement.children("dd").length === 1
      ? $(element).prev("dd").text().trim() : "";
    const sibling = definition ? $(element).next("dd").text().trim() || preceding : $(element).next().text().trim();
    const parent = $(element).parent().text().trim();
    const fact = sibling || (parent.startsWith(label) ? parent.slice(label.length).replace(/^\s*:\s*/, "").trim() : "");
    if (fact.length < 160) setFact(label, fact);
  });
  const structuredNumber = (key: string, value: unknown) => {
    const number = romanianNumber(value);
    if (number !== undefined && rawDetails[key] === undefined) rawDetails[key] = number;
  };
  structuredNumber("rooms", property.numberOfRooms);
  structuredNumber("bathrooms", property.numberOfBathroomsTotal);
  structuredNumber("yearBuilt", property.yearBuilt);
  const floorSize = object(property.floorSize);
  if (type !== "Land" && typeof property.floorSize === "number") structuredNumber("usableAreaSqm", property.floorSize);
  if (type !== "Land" && floorSize && ["MTK", "m2", "m²", "mp", "SQM"].includes(String(floorSize.unitCode ?? floorSize.unitText)))
    structuredNumber("usableAreaSqm", floorSize.value);
  if (type === "Land") {
    structuredNumber("areaSqm", rawDetails.plotAreaSqm ?? facts.get("suprafata"));
    const designation = normalized(facts.get("tip teren") ?? facts.get("clasificare teren") ?? "");
    if (designation === "intravilan" || designation === "extravilan") rawDetails.designation = designation;
    if (/agricol/.test(path)) rawDetails.use = "agricultural";
  }
  const details: Record<string, unknown> = {};
  const registry: Record<string, { schema: { safeParse: (input: unknown) => { success: boolean } } }> = propertyFields[type];
  for (const [key, field] of fieldsFor(type, "ro")) {
    const value = rawDetails[key];
    if (value !== undefined) {
      if (registry[key].schema.safeParse(value).success) details[key] = value;
      else warnings.push(`Review ${field.label}; the source value is outside the supported range.`);
    }
  }
  const address = linked(property.address) ?? linked(subject.address) ?? linked(place?.address) ?? linked(entity.address) ?? {};
  const geo = linked(property.geo) ?? linked(subject.geo) ?? linked(place?.geo) ?? linked(entity.geo) ?? {};
  const draft: PropertyImportDraft = {
    market: "ro", type, mode, details, terms: defaultTerms("ro"), photos: [],
    address: text(address.streetAddress) ?? facts.get("adresa"),
    city: [text(address.addressLocality), text(address.addressRegion)].filter(Boolean).join(", ") || facts.get("localitate"),
    zip: text(address.postalCode) ?? facts.get("cod postal"),
    neighborhood: facts.get("zona"),
  };
  const lat = romanianNumber(geo.latitude), lng = romanianNumber(geo.longitude);
  if (lat !== undefined && lat >= -85 && lat <= 85) draft.lat = lat;
  if (lng !== undefined && lng >= -180 && lng <= 180) draft.lng = lng;
  const specification = linked(offer.priceSpecification);
  const currency = text(offer.priceCurrency) ?? text(specification?.priceCurrency) ?? $('meta[property="product:price:currency"]').attr("content");
  const price = romanianNumber(offer.price ?? specification?.price ?? $('meta[property="product:price:amount"]').attr("content"));
  const priceFact = facts.get("pret");
  const perArea = !!specification?.referenceQuantity || ["MTK", "m2", "m²", "mp", "SQM"].includes(String(specification?.unitCode ?? specification?.unitText)) ||
    /\/\s*(?:mp|m2|m²)/i.test(priceFact ?? "");
  if (!perArea && currency?.toUpperCase() === "EUR" && price !== undefined && price > 0 && price <= 1e9) draft.price = price;
  else if (!perArea && priceFact && /(?:EUR|euro|€)\s*$/i.test(priceFact)) {
    const number = romanianNumber(priceFact);
    if (number !== undefined && number > 0 && number <= 1e9) draft.price = number;
  }
  if (draft.price === undefined) warnings.push("Enter the total asking price in EUR; no currency conversion or per-square-metre calculation is performed.");
  const imageValues = [property.image, subject.image, entity.image].flatMap(value => Array.isArray(value) ? value : value ? [value] : []);
  if (!imageValues.length) {
    const image = $('meta[property="og:image"]').attr("content");
    if (image) imageValues.push(image);
  }
  const photos: string[] = [];
  for (const value of imageValues) {
    const image = typeof value === "string" ? value : text(linked(value)?.contentUrl) ?? text(linked(value)?.url);
    if (!image) continue;
    try {
      const url = options.photoUrl(image);
      if (!photos.includes(url)) photos.push(url);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      warnings.push("A photo uses an unsupported host. Upload an authorized copy in the review form to transform it.");
    }
  }
  if (photos.length > 12) warnings.push("Only the first 12 source photos will be imported, matching the listing photo limit.");
  warnings.push("Review every fact and the map pin. Missing details are not invented. Write your own description; source marketing copy is not imported.");
  const commonFields = { price: "Price", address: "Street address", city: "Locality / county", zip: "Postal code", lat: "Latitude", lng: "Longitude" } as const;
  const missing = Object.entries(commonFields).filter(([key]) => draft[key as keyof PropertyImportDraft] === undefined).map(([, label]) => String(label));
  for (const [key, field] of fieldsFor(type, "ro")) if (field.required && details[key] === undefined) missing.push(field.label);
  if (!photos.length) missing.push("Photos");
  missing.push("Description");
  return { draft, photos: photos.slice(0, 12), photoCount: photos.length, warnings: [...new Set(warnings)], missing };
}
