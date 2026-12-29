import { z } from "zod";
import type { Listing, SearchFilters } from "./types";
import type { Market } from "./market";
import { fieldsFor, propertyTypes, type PropertyField } from "./property-model";

const numberParam = (value: string | null) => value === null || value === "" ? null : Number(value);
const optionalNumber = (min: number, max: number) => z.number().finite().min(min).max(max).nullable();
const range = z.object({ min: optionalNumber(-1000000000, 1000000000), max: optionalNumber(-1000000000, 1000000000) }).strict();
const schema = z.object({
  mode: z.enum(["buy", "rent"]), q: z.string().max(120),
  min: optionalNumber(0, 1000000000), max: optionalNumber(0, 1000000000),
  rooms: optionalNumber(1, 100), bedrooms: optionalNumber(0, 100), bathrooms: optionalNumber(0, 100),
  type: z.enum(["", ...propertyTypes]), pets: z.boolean(),
  vat: z.enum(["", "included", "excluded", "exempt", "not-applicable", "unknown"]),
  attributes: z.record(z.string().max(60), z.union([z.string().max(200), range])),
  sort: z.enum(["recommended", "price-asc", "price-desc", "newest"]),
  bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
}).superRefine((f, ctx) => {
  const add = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  if (f.min !== null && f.max !== null && f.min > f.max) add(["min"], "Minimum price cannot exceed maximum price.");
  if (f.bounds && !(f.bounds[0] >= -180 && f.bounds[2] <= 180 && f.bounds[1] >= -90 && f.bounds[3] <= 90 && f.bounds[0] < f.bounds[2] && f.bounds[1] < f.bounds[3]))
    add(["bounds"], "Invalid map bounds.");
  if ([f.rooms, f.bedrooms].some(n => n !== null && !Number.isInteger(n)) || (f.bathrooms !== null && !Number.isInteger(f.bathrooms * 2)))
    add(["rooms"], "Enter whole room counts and half-step bathrooms.");
  for (const [key, value] of Object.entries(f.attributes)) {
    const field = propertyFilterFields(f.type, "ro").concat(propertyFilterFields(f.type, "us")).find(([name]) => name === key)?.[1];
    if (!field || ["rooms", "bedrooms", "bathrooms"].includes(key)) {
      add(["attributes", key], "Choose a property type and applicable filters.");
      continue;
    }
    if (typeof value === "string") {
      if (field.kind === "number" || (field.kind === "select" && !field.choices?.includes(value)))
        add(["attributes", key], "Invalid property filter.");
    } else {
      if (field.kind !== "number" || (value.min !== null && value.max !== null && value.min > value.max) ||
        [value.min, value.max].some(n => n !== null && ((field.min !== undefined && n < field.min) || (field.max !== undefined && n > field.max) || (field.integer && !Number.isInteger(n)))))
        add(["attributes", key], "Enter valid property ranges with minimum no greater than maximum.");
    }
  }
});
export const defaultFilters: SearchFilters = {
  market: "us", mode: "buy", q: "Austin, TX", min: null, max: null, rooms: null, bedrooms: null, bathrooms: null,
  type: "", pets: false, attributes: {}, vat: "", sort: "recommended", bounds: null,
};
export const filtersForMarket = (market: Market): SearchFilters => ({ ...defaultFilters, market, attributes: {}, q: market === "ro" ? "" : defaultFilters.q });
export const propertyFilterFields = (type: SearchFilters["type"], market: Market): [string, PropertyField][] =>
  type ? fieldsFor(type, market).filter(([key]) => !["rooms", "bedrooms", "bathrooms"].includes(key))
    : fieldsFor("House", market).filter(([key]) => ["usableAreaSqm", "yearBuilt"].includes(key));
export function parseFilters(params: URLSearchParams, market: Market = "us"): SearchFilters {
  if (params.has("market") && params.get("market") !== market) throw new Error("This saved search belongs to another market.");
  const type = z.enum(["", ...propertyTypes]).parse(params.get("type") ?? "");
  const allowed = new Set(propertyFilterFields(type, market).map(([key]) => key));
  const seen = new Set<string>();
  const attributes: SearchFilters["attributes"] = Object.create(null);
  for (const [key, value] of params) {
    if (key.startsWith("min.") || key.startsWith("max.") || key.startsWith("attr.")) {
      if (!allowed.has(key.slice(key.indexOf(".") + 1))) throw new Error("Choose a property type and applicable filters.");
      if (seen.has(key)) throw new Error("Conflicting property filter.");
      seen.add(key);
    }
    if (key.startsWith("min.") || key.startsWith("max.")) {
      const name = key.slice(4);
      const existing = attributes[name];
      if (typeof existing === "string") throw new Error("Conflicting property filter.");
      attributes[name] = { ...(existing ?? { min: null, max: null }), [key.slice(0, 3)]: numberParam(value) };
    } else if (key.startsWith("attr.")) {
      const name = key.slice(5);
      if (attributes[name] !== undefined) throw new Error("Conflicting property filter.");
      attributes[name] = value;
    }
  }
  const legacyBeds = numberParam(params.get("beds"));
  const f = schema.parse({
    mode: params.get("mode") ?? "buy", q: (params.get("q") ?? filtersForMarket(market).q).trim(),
    min: numberParam(params.get("min")), max: numberParam(params.get("max")),
    rooms: numberParam(params.get("rooms")) ?? (market === "ro" && legacyBeds !== null ? legacyBeds + 1 : null),
    bedrooms: numberParam(params.get("bedrooms")) ?? (market === "us" ? legacyBeds : null),
    bathrooms: numberParam(params.get("bathrooms") ?? params.get("baths")),
    type, pets: params.get("pets") === "true",
    attributes, vat: params.get("vat") ?? "", sort: params.get("sort") ?? "recommended",
    bounds: params.get("bounds")?.split(",").map(Number) ?? null,
  });
  if ((market === "ro" && f.bedrooms !== null) || (market === "us" && f.rooms !== null))
    throw new Error("Use rooms for Romania and bedrooms for the US.");
  return { ...f, market };
}
export function serializeFilters(f: SearchFilters) {
  const p = new URLSearchParams({ market: f.market, mode: f.mode, q: f.q });
  for (const key of ["min", "max", "rooms", "bedrooms", "bathrooms"] as const) {
    if (f[key] !== null) p.set(key, String(f[key]));
  }
  if (f.type) p.set("type", f.type);
  if (f.pets && f.mode === "rent") p.set("pets", "true");
  if (f.vat) p.set("vat", f.vat);
  for (const [key, value] of Object.entries(f.attributes)) {
    if (typeof value === "string") p.set(`attr.${key}`, value);
    else for (const bound of ["min", "max"] as const) if (value[bound] !== null) p.set(`${bound}.${key}`, String(value[bound]));
  }
  if (f.sort !== "recommended") p.set("sort", f.sort);
  if (f.bounds) p.set("bounds", f.bounds.join(","));
  return p.toString();
}
export function searchListings<T extends Listing>(inventory: T[], f: SearchFilters) {
  const normalize = (value: string) => value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/,/g, "").trim();
  const q = normalize(f.q);
  const results = inventory.filter(l => {
    const text = normalize([l.address, l.neighborhood, l.city, l.zip].filter(v => typeof v === "string").join(" "));
    const d: Record<string, unknown> = l.details;
    return l.status === "active" && l.market === f.market && l.mode === f.mode && (!q || text.includes(q)) &&
      (f.min === null || (l.price !== null && l.price >= f.min)) && (f.max === null || (l.price !== null && l.price <= f.max)) &&
      (f.rooms === null || (typeof d.rooms === "number" && d.rooms >= f.rooms)) &&
      (f.bedrooms === null || (typeof d.bedrooms === "number" && d.bedrooms >= f.bedrooms)) &&
      (f.bathrooms === null || (typeof d.bathrooms === "number" && d.bathrooms >= f.bathrooms)) &&
      (!f.type || l.type === f.type) && (!f.vat || l.terms.vat.status === f.vat) &&
      (!f.pets || f.mode !== "rent" || l.terms.petPolicy === "cats-and-dogs") &&
      Object.entries(f.attributes).every(([key, criterion]) => {
        const value = d[key];
        if (typeof criterion === "string") return typeof value === "string" && (propertyFilterFields(l.type, l.market).find(([name]) => name === key)?.[1].kind === "text"
          ? normalize(value).includes(normalize(criterion)) : value === criterion);
        return typeof value === "number" && (criterion.min === null || value >= criterion.min) && (criterion.max === null || value <= criterion.max);
      }) &&
      (!f.bounds || (l.lng !== null && l.lat !== null && l.lng >= f.bounds[0] && l.lng <= f.bounds[2] && l.lat >= f.bounds[1] && l.lat <= f.bounds[3]));
  });
  return results.sort((a, b) => {
    if ((f.sort === "price-asc" || f.sort === "price-desc") && (a.price === null || b.price === null))
      return a.price === b.price ? a.id.localeCompare(b.id) : a.price === null ? 1 : -1;
    const diff = f.sort === "price-asc" && a.price !== null && b.price !== null ? a.price - b.price
      : f.sort === "price-desc" && a.price !== null && b.price !== null ? b.price - a.price : a.daysListed - b.daysListed;
    return diff || a.id.localeCompare(b.id);
  });
}
