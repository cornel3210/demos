import { describe, expect, it } from "vitest";
import { listings } from "../src/lib/listings";
import { defaultFilters, parseFilters, searchListings, serializeFilters } from "../src/lib/search";

describe("property discovery", () => {
  it("keeps sale and rental inventory and pricing separate", () => {
    const sale = searchListings(listings, defaultFilters);
    const rent = searchListings(listings, { ...defaultFilters, mode: "rent", max: 2500 });
    expect(sale).toHaveLength(12);
    expect(rent.length).toBeGreaterThan(0);
    expect(rent.every(l => l.mode === "rent" && l.price <= 2500)).toBe(true);
  });
  it("round-trips all shareable filters, including viewport and zero price", () => {
    const f = { ...defaultFilters, q: "East Austin", min: 0, max: 800000, bedrooms: 2, bathrooms: 1.5, type: "House" as const, sort: "price-desc" as const, bounds: [-97.8, 30.2, -97.6, 30.4] as [number, number, number, number] };
    expect(parseFilters(new URLSearchParams(serializeFilters(f)))).toEqual(f);
  });
  it("rejects malformed, non-finite, inverted and out-of-range filter values", () => {
    for (const q of ["min=nan", "min=Infinity", "min=900&max=100", "beds=-1", "bounds=-200,30,-97,31", "bounds=-97,31,-98,30", "bounds=1,2,3", "mode=lease", "type=Castle", "sort=random"]) {
      expect(() => parseFilters(new URLSearchParams(q))).toThrow();
    }
  });
  it("matches neighborhoods and ZIPs, not just cities", () => {
    expect(searchListings(listings, { ...defaultFilters, q: "East Austin" }).map(l => l.id)).toEqual(["ha-01", "ha-07"]);
    expect(searchListings(listings, { ...defaultFilters, q: "78704" }).every(l => l.zip === "78704")).toBe(true);
    expect(searchListings(listings, { ...defaultFilters, q: "Seattle" })).toEqual([]);
  });
  it("applies map bounds and never displays withdrawn inventory", () => {
    const f = { ...defaultFilters, bounds: [-97.72, 30.26, -97.71, 30.27] as [number, number, number, number] };
    expect(searchListings(listings, f).map(l => l.id)).toEqual(["ha-01"]);
    expect(searchListings([{ ...listings[0], status: "withdrawn" }], defaultFilters)).toEqual([]);
  });
  it("does not mistake unknown or cat-only pet policies for dog permission", () => {
    const result = searchListings(listings, { ...defaultFilters, mode: "rent", pets: true });
    expect(result.length).toBeGreaterThan(0);
    expect(result.every(l => l.terms.petPolicy === "cats-and-dogs")).toBe(true);
  });
  it("sorts deterministically without mutating the source inventory", () => {
    const ids = listings.map(l => l.id);
    const result = searchListings(listings, { ...defaultFilters, sort: "price-asc" });
    expect(result.map(l => l.price)).toEqual(result.map(l => l.price).toSorted((a, b) => a - b));
    expect(listings.map(l => l.id)).toEqual(ids);
  });
  it("keeps unknown prices last in both sorts and excludes unknown prices and coordinates from numeric filters", () => {
    const unknown = { ...listings[0], id: "unknown", price: null, lat: null, lng: null };
    const inventory = [unknown, listings[0]];
    for (const sort of ["price-asc", "price-desc"] as const)
      expect(searchListings(inventory, { ...defaultFilters, sort }).map(l => l.id)).toEqual([listings[0].id, "unknown"]);
    for (const filter of [{ min: 0 }, { max: 1000000 }, { bounds: [-180, -85, 180, 85] as [number, number, number, number] }])
      expect(searchListings(inventory, { ...defaultFilters, ...filter }).map(l => l.id)).toEqual([listings[0].id]);
    expect(searchListings(inventory, { ...defaultFilters, q: "null" })).toEqual([]);
  });
});
