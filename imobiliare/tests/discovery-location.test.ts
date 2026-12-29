import { describe, expect, it } from "vitest";
import { geolocationEnabled, geojsLocation, localDiscoveryFilters, locationCookie, LOCATION_MAX_AGE, preferredLocation, readLocationCookie, selectedLocation } from "../src/lib/discovery-location";
import { listings, romanianListings } from "../src/lib/listings";
import { filtersForMarket } from "../src/lib/search";

const now = 1800000000000;
const detected = geojsLocation({ city: "Bucharest", region: "București", country_code: "RO", ip: "192.0.2.1", latitude: "44.4" }, "ro", now);
const encode = (value: unknown) => encodeURIComponent(JSON.stringify(value));

describe("automatic discovery locations", () => {
  it("remembers only validated locality data, not IP or coordinate fields", () => {
    expect(detected).toEqual({ version: 1, market: "ro", city: "Bucharest", region: "București", country: "RO",
      source: "detected", expiresAt: now + LOCATION_MAX_AGE * 1000 });
    const cookie = locationCookie(detected, true);
    expect(cookie).toContain("SameSite=Lax; Secure");
    expect(cookie).not.toContain("192.0.2.1");
    expect(readLocationCookie(cookie.split(";")[0].split("=")[1], "ro", now)).toEqual(detected);
  });
  it("ignores malformed, expired, future, unsupported and other-market cookies", () => {
    for (const value of [undefined, "%", "not-json", encode({ ...detected, version: 2 }),
      encode({ ...detected, expiresAt: now }), encode({ ...detected, expiresAt: now + LOCATION_MAX_AGE * 2000 }),
      encode({ ...detected, city: "" }), encode({ ...detected, country: "invalid" }), "a".repeat(4001)]) {
      expect(readLocationCookie(value, "ro", now)).toBeNull();
    }
    expect(readLocationCookie(encode(detected), "us", now)).toBeNull();
  });
  it("rejects GeoJS responses without a usable city or country", () => {
    for (const data of [{ country_code: "RO" }, { city: "   ", country_code: "RO" },
      { city: "Bucharest" }, { city: "a".repeat(121), country_code: "RO" }, null]) {
      expect(() => geojsLocation(data, "ro", now)).toThrow();
    }
  });
  it("prioritizes profile location without modifying it or the remembered city", () => {
    const saved = "  Mogoșoaia  ";
    expect(preferredLocation(saved, detected)).toEqual({ query: "Mogoșoaia", label: "Mogoșoaia", source: "profile" });
    expect(detected.city).toBe("Bucharest");
    expect(preferredLocation("", detected)).toMatchObject({ query: "București", label: "Bucharest, București", source: "detected" });
    expect(preferredLocation(" ", null)).toBeNull();
  });
  it("uses matching localities but preserves other filters and the market when no local stock exists", () => {
    const filters = { ...filtersForMarket("ro"), min: 150000, type: "Land" as const };
    const found = localDiscoveryFilters(romanianListings, filters, "ro", preferredLocation("", detected));
    expect(found).toEqual({ filters: { ...filters, q: "București" }, fallback: false });
    const abroad = geojsLocation({ city: "Berlin", country_code: "DE" }, "ro", now);
    expect(localDiscoveryFilters(romanianListings, filters, "ro", preferredLocation("", abroad)))
      .toEqual({ filters, fallback: true });
    expect(localDiscoveryFilters(listings, filtersForMarket("us"), "us", preferredLocation("New York", null)))
      .toEqual({ filters: filtersForMarket("us"), fallback: true });
  });
  it("remembers manual selections without confusing them with an IP lookup", () => {
    const chosen = selectedLocation("  Zilker  ", "us", now);
    expect(chosen).toMatchObject({ city: "Zilker", region: "", country: "US", source: "selected" });
    expect(preferredLocation("", chosen)).toEqual({ query: "Zilker", label: "Zilker", source: "selected", country: "US" });
    expect(locationCookie(chosen, false)).not.toContain("; Secure");
  });
  it("supports disabling GeoJS and rejects invalid operator configuration", () => {
    expect(geolocationEnabled({})).toBe(true);
    expect(geolocationEnabled({ HOMEATLAS_GEOLOCATION: "off" })).toBe(false);
    expect(() => geolocationEnabled({ HOMEATLAS_GEOLOCATION: "other" })).toThrow();
  });
});
