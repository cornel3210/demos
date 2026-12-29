import { z } from "zod";
import type { Market } from "./market";
import type { Listing, SearchFilters } from "./types";
import { filtersForMarket, searchListings } from "./search";

export const LOCATION_COOKIE = "homeatlas_location";
export const LOCATION_MAX_AGE = 30 * 24 * 60 * 60;
export const GEOJS_URL = "https://get.geojs.io/v1/ip/geo.json";
const locality = z.string().trim().min(1).max(120);
const cookieSchema = z.object({
  version: z.literal(1),
  market: z.enum(["us", "ro"]),
  city: locality,
  region: z.string().trim().max(120),
  country: z.string().regex(/^[A-Z]{2}$/),
  source: z.enum(["detected", "selected"]),
  expiresAt: z.number().int().positive(),
});
export type RememberedLocation = z.infer<typeof cookieSchema>;
export type DiscoveryLocation = { query: string; label: string; source: "profile" | "detected" | "selected"; country?: string };

export function geolocationEnabled(env: Record<string, string | undefined> = process.env) {
  const provider = z.enum(["geojs", "off"]).parse(env.HOMEATLAS_GEOLOCATION || "geojs");
  return provider === "geojs";
}

export function readLocationCookie(value: string | undefined, market: Market, now = Date.now()): RememberedLocation | null {
  if (!value || value.length > 4000) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(value));
  } catch {
    return null;
  }
  const result = cookieSchema.safeParse(parsed);
  if (!result.success || result.data.market !== market || result.data.expiresAt <= now ||
      result.data.expiresAt > now + LOCATION_MAX_AGE * 1000 + 300000) return null;
  return result.data;
}

export function locationCookie(location: RememberedLocation, secure: boolean) {
  return `${LOCATION_COOKIE}=${encodeURIComponent(JSON.stringify(cookieSchema.parse(location)))}; Path=/; Max-Age=${LOCATION_MAX_AGE}; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function geojsLocation(data: unknown, market: Market, now = Date.now()): RememberedLocation {
  const result = z.object({
    city: locality,
    region: z.string().trim().max(120).optional(),
    country_code: z.string().regex(/^[A-Z]{2}$/),
  }).parse(data);
  return { version: 1, market, city: result.city, region: result.region || "", country: result.country_code,
    source: "detected", expiresAt: now + LOCATION_MAX_AGE * 1000 };
}

export function selectedLocation(city: string, market: Market, now = Date.now()): RememberedLocation {
  return cookieSchema.parse({ version: 1, market, city, region: "", country: market === "ro" ? "RO" : "US",
    source: "selected", expiresAt: now + LOCATION_MAX_AGE * 1000 });
}

export function preferredLocation(profile: string, remembered: RememberedLocation | null): DiscoveryLocation | null {
  const query = (city: string) => city.replace(/\bBucharest\b/gi, "București");
  if (profile.trim()) return { query: query(profile.trim()), label: profile.trim(), source: "profile" };
  if (!remembered) return null;
  return { query: query(remembered.city), label: [remembered.city, remembered.region].filter(Boolean).join(", "),
    source: remembered.source, country: remembered.country };
}

export function localDiscoveryFilters(inventory: Listing[], filters: SearchFilters, market: Market, location: DiscoveryLocation | null) {
  if (!location) return { filters, fallback: false };
  const compatible = !location.country || location.country === (market === "ro" ? "RO" : "US");
  const local = { ...filtersForMarket(market), mode: filters.mode, q: location.query };
  const matches = compatible && searchListings(inventory, local).length > 0;
  return { filters: { ...filters, q: matches ? location.query : filtersForMarket(market).q }, fallback: !matches };
}
