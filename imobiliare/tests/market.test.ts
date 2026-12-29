import { describe, expect, it } from "vitest";
import { allSampleListings, listings, priceLabel, romanianListings } from "../src/lib/listings";
import { areaLabel, areaValue, listingMarket, localize, plotAreaLabel } from "../src/lib/market";
import { listingInputSchema, listingPayload, propertyIdSchema } from "../src/lib/property-schema";
import { profileDetailsSchema } from "../src/lib/profile";
import { filtersForMarket, parseFilters, searchListings } from "../src/lib/search";
import { marketConfig } from "../src/lib/market-config";
import { importedListingInputSchema, storedListingPayload } from "../src/lib/property-schema";
import { importedDraftInput } from "../src/lib/property-import-publish";
import { parseStoriaImportHtml } from "../src/lib/property-import-storia";
import { storiaListing, storiaProperty } from "./fixtures/storia-import";

describe("market compatibility and land", () => {
  it("keeps imported missing facts unknown, validates supplied facts and renders unknown price/area honestly", () => {
    const url = storiaListing("Missing");
    const parsed = parseStoriaImportHtml(storiaProperty(url, false), url);
    const draft = { ...parsed.draft, price: undefined, details: { ...parsed.draft.details, usableAreaSqm: undefined } };
    const imported = importedDraftInput(url, draft, "An original factual property description.");
    expect(storedListingPayload(imported)).toMatchObject({ price: null, address: null, lat: null, details: { usableAreaSqm: null } });
    expect(priceLabel(imported)).toBe("Price not provided");
    expect(areaLabel(imported)).toBe("Not specified");
    expect(importedListingInputSchema.safeParse({ ...imported, price: -1 }).success).toBe(false);
    expect(importedListingInputSchema.safeParse({ ...imported, zip: "123" }).success).toBe(false);
    expect(importedListingInputSchema.safeParse({ ...imported, details: { ...imported.details, usableAreaSqm: 120, builtAreaSqm: 100 } }).success).toBe(false);
    expect(listingInputSchema.safeParse(imported).success).toBe(false);
  });
  it("validates all samples while retaining legacy US pricing and area semantics", () => {
    for (const listing of allSampleListings) {
      expect(listingInputSchema.safeParse(listingPayload(listing)).success, listing.id).toBe(true);
      expect(propertyIdSchema.parse(listing.id)).toBe(listing.id);
    }
    expect(listingMarket(listings[0])).toBe("us");
    expect(priceLabel(listings[0])).toBe("$685,000");
    expect(areaLabel(listings[0])).toBe("1,840 sqft");
    expect(profileDetailsSchema.parse({ budgetMax: 700000 })).toMatchObject({ budgetMax: 700000, budgetCurrency: "USD" });
    expect(profileDetailsSchema.parse({ budgetMax: 200000, budgetCurrency: "EUR" }).budgetCurrency).toBe("EUR");
  });
  it("validates market-specific postal codes and preserves metric building area", () => {
    const ro = listingInputSchema.parse(listingPayload(romanianListings[0]));
    expect(areaValue(ro)).toBeCloseTo(171);
    expect(priceLabel(ro, "ro")).toBe("125.000 €");
    expect(areaLabel(ro, "ro")).toBe("171 m²");
    expect(listingInputSchema.safeParse({ ...ro, zip: "78704" }).success).toBe(false);
    expect(listingInputSchema.safeParse({ ...ro, market: "us" }).success).toBe(false);
    const us = listingInputSchema.parse(listingPayload(listings[0]));
    expect(listingInputSchema.safeParse({ ...us, sqft: 1840.5 }).success).toBe(false);
    expect(listingInputSchema.safeParse({ ...ro, details: { ...ro.details, usableAreaSqm: 65.5 } }).success).toBe(true);
  });
  it("requires structured land details and rejects building facts on a plot", () => {
    const plot = listingInputSchema.parse(listingPayload(romanianListings[2]));
    expect(areaLabel(plot, "ro")).toBe("650 m²");
    expect(areaValue({ ...plot, market: "us" })).toBeCloseTo(650 / 0.09290304);
    for (const change of [{ landDetails: undefined }, { beds: 1 }, { baths: 1 }, { sqft: 100 }, { yearBuilt: 2020 }, { parking: 1 }, { hoa: 0 }]) {
      expect(listingInputSchema.safeParse({ ...plot, ...change }).success).toBe(false);
    }
    expect(listingInputSchema.safeParse({ ...plot, details: { ...plot.details, areaSqm: 0 } }).success).toBe(false);
    expect(listingInputSchema.safeParse({ ...plot, details: { ...plot.details, bathrooms: 1 } }).success).toBe(false);
    expect(listingInputSchema.safeParse({ ...plot, type: "House", beds: 2, baths: 1, sqft: 600, yearBuilt: 2020 }).success).toBe(false);
  });
  it("labels home plot area separately from interior area in metric and US units", () => {
    const house = romanianListings.find(listing => listing.type === "House");
    if (!house || house.type !== "House") throw new Error("Missing house fixture");
    const home = { ...house, details: { ...house.details, usableAreaSqm: 100, plotAreaSqm: 500 } };
    expect(areaLabel(home, "ro")).toBe("100 m²");
    expect(plotAreaLabel(home, "ro")).toBe("500 m²");
    expect(plotAreaLabel({ ...home, market: "us", details: { ...home.details, plotAreaSqm: 92.90304 } }, "en")).toBe("1,000 sqft");
    for (const property of romanianListings.filter(listing => listing.type === "Condo" || listing.type === "Land"))
      expect(plotAreaLabel(property, "ro")).toBeNull();
    const industrial = listingInputSchema.parse({ ...listingPayload(home), type: "Industrial",
      details: { usableAreaSqm: 100, bathrooms: 1, plotAreaSqm: null } });
    expect(plotAreaLabel(industrial, "ro")).toBeNull();
  });
  it("searches Romanian diacritics, land and sale/rent with independent defaults", () => {
    const ro = filtersForMarket("ro");
    expect(parseFilters(new URLSearchParams(), "ro").q).toBe("");
    expect(parseFilters(new URLSearchParams()).q).toBe("Austin, TX");
    expect(searchListings(romanianListings, { ...ro, q: "Mogosoaia" }).map(l => l.id)).toEqual(["ha-107"]);
    expect(searchListings(romanianListings, { ...ro, type: "Land" }).map(l => l.id)).toEqual(["ha-103", "ha-107", "ha-111"]);
    expect(searchListings(romanianListings, { ...ro, type: "Land", rooms: 1 })).toEqual([]);
    expect(searchListings(romanianListings, { ...ro, q: "Bucuresti" }).every(l => l.city === "București")).toBe(true);
    expect(searchListings(romanianListings, { ...ro, mode: "rent" })).toHaveLength(6);
  });
  it("localizes market branding and placeholders without changing user-supplied values", () => {
    expect(localize("HomeAtlas messages", "ro", "en")).toBe("Atlas Imobiliar messages");
    expect(localize("Save property", "ro", "ro")).not.toBe("Save property");
    expect(localize("Profile for {0}", "ro", "ro", { 0: "HomeAtlas User" })).toContain("HomeAtlas User");
    expect(localize("HomeAtlas messages", "us", "en")).toBe("HomeAtlas messages");
  });
  it("rejects an invalid startup market rather than silently changing inventory", () => {
    const previous = process.env.HOMEATLAS_MARKET;
    try {
      process.env.HOMEATLAS_MARKET = "invalid";
      expect(() => marketConfig()).toThrow();
    } finally {
      if (previous === undefined) delete process.env.HOMEATLAS_MARKET;
      else process.env.HOMEATLAS_MARKET = previous;
    }
  });
});
