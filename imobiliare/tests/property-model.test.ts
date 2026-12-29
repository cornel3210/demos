import { describe, expect, it } from "vitest";
import { defaultTerms, propertyTypes, type PropertyType } from "../src/lib/property-model";
import { listingInputSchema, listingPayload } from "../src/lib/property-schema";
import { listings } from "../src/lib/listings";
import { filtersForMarket, parseFilters, searchListings, serializeFilters } from "../src/lib/search";
import type { Listing } from "../src/lib/types";

function fixture(type: PropertyType, market: "us" | "ro" = "ro") {
  const building = { usableAreaSqm: 100, bathrooms: 1 };
  const residential = { ...building, ...(market === "ro" ? { rooms: 3 } : { bedrooms: 2 }) };
  const details = type === "Land" ? { areaSqm: 800, designation: "intravilan", water: "at-boundary" }
    : type === "House" || type === "Townhouse" ? { ...residential, plotAreaSqm: 250 }
    : type === "Condo" || type === "Studio" ? { ...residential, floor: 2, buildingFloors: 6 }
    : type === "Office" ? { ...building, officeClass: "A", workstations: 12 }
    : type === "Commercial" ? { ...building, commercialKind: "retail", permittedActivity: "Comerț și servicii" }
    : { ...building, industrialKind: "warehouse", clearHeightM: 8, loadingDocks: 2, threePhase: "yes" };
  return { ...listingPayload(listings[0]), market, zip: market === "ro" ? "032451" : "78704",
    terms: defaultTerms(market), type, details };
}
function listing(type: PropertyType) {
  return { ...listings[0], ...listingInputSchema.parse(fixture(type)) } as Listing;
}

describe("type-specific listing contract", () => {
  for (const market of ["us", "ro"] as const) {
    it.each(propertyTypes)(`validates %s in ${market} without accepting another type's attributes`, type => {
      const input = fixture(type, market);
      expect(listingInputSchema.safeParse(input).success).toBe(true);
      expect(listingInputSchema.safeParse({ ...input, details: { ...input.details, outbuildings: 1 } }).success).toBe(false);
      const forbidden = type === "Land" ? { bathrooms: 1 } : type === "House" || type === "Townhouse" ? { floor: 2 } : { gardenAreaSqm: 100 };
      expect(listingInputSchema.safeParse({ ...input, details: { ...input.details, ...forbidden } }).success).toBe(false);
    });
    it(`defaults a studio's ${market === "ro" ? "rooms to one" : "bedrooms to zero"} but permits an explicit override`, () => {
      const input = fixture("Studio", market);
      const key = market === "ro" ? "rooms" : "bedrooms";
      const details: Record<string, unknown> = { ...input.details };
      delete details[key];
      expect(listingInputSchema.parse({ ...input, details }).details).toHaveProperty(key, market === "ro" ? 1 : 0);
      expect(listingInputSchema.parse({ ...input, details: { ...details, [key]: 2 } }).details).toHaveProperty(key, 2);
      expect(listingInputSchema.safeParse({ ...input, details: { ...details, [key]: null } }).success).toBe(false);
    });
    it(`requires the correct accommodation field in ${market}`, () => {
      const input = fixture("Condo", market);
      const details: Record<string, unknown> = { ...input.details };
      delete details[market === "ro" ? "rooms" : "bedrooms"];
      expect(listingInputSchema.safeParse({ ...input, details }).success).toBe(false);
      expect(listingInputSchema.safeParse({ ...input, details: { ...input.details, [market === "ro" ? "bedrooms" : "rooms"]: 2 } }).success).toBe(false);
    });
  }
  it("checks bathroom increments, area, floors and renovation consistency", () => {
    const input = fixture("Condo");
    for (const change of [{ bathrooms: 0 }, { bathrooms: 1.2 }, { floor: 7 }, { builtAreaSqm: 90 }, { yearBuilt: 2020, renovatedYear: 2019 }]) {
      expect(listingInputSchema.safeParse({ ...input, details: { ...input.details, ...change } }).success).toBe(false);
    }
    const house = fixture("House");
    expect(listingInputSchema.safeParse({ ...house, details: { ...house.details, gardenAreaSqm: 251 } }).success).toBe(false);
    const business = fixture("Office");
    expect(listingInputSchema.safeParse({ ...business, details: { ...business.details, bathrooms: 0 } }).success).toBe(true);
  });
  it("makes Romanian TVA explicit and requires a rate only for included/excluded TVA", () => {
    const input = fixture("Commercial");
    for (const status of ["included", "excluded"]) {
      expect(listingInputSchema.safeParse({ ...input, terms: { ...input.terms, vat: { status, rate: 21 } } }).success).toBe(true);
      expect(listingInputSchema.safeParse({ ...input, terms: { ...input.terms, vat: { status, rate: null } } }).success).toBe(false);
    }
    expect(listingInputSchema.safeParse({ ...input, terms: { ...input.terms, vat: { status: "exempt", rate: 0 } } }).success).toBe(false);
    expect(listingInputSchema.safeParse({ ...fixture("Commercial", "us"), terms: { ...input.terms, vat: { status: "included", rate: 21 } } }).success).toBe(false);
    expect(listingInputSchema.safeParse({ ...input, terms: { ...input.terms, vat: undefined } }).success).toBe(false);
  });
});

describe("type-specific discovery", () => {
  it("filters interior area and construction year across building types without requiring a type", () => {
    const filters = parseFilters(new URLSearchParams("min.usableAreaSqm=90&max.usableAreaSqm=110&min.yearBuilt=2000&max.yearBuilt=2020"), "ro");
    const condo = listing("Condo"), office = listing("Office");
    if (condo.type !== "Condo" || office.type !== "Office") throw new Error("Unexpected fixture type");
    condo.details.yearBuilt = 2010;
    office.details.yearBuilt = 1990;
    expect(searchListings([condo, office, listing("Land")], filters)).toEqual([condo]);
    office.details.yearBuilt = null;
    expect(searchListings([office], filters)).toEqual([]);
    expect(parseFilters(new URLSearchParams(serializeFilters(filters)), "ro")).toEqual(filters);
    for (const query of ["min.yearBuilt=2020&max.yearBuilt=2000", "min.yearBuilt=2000.5", "min.usableAreaSqm=-1"])
      expect(() => parseFilters(new URLSearchParams(query), "ro")).toThrow();
  });
  it("round-trips numeric ranges, categorical filters, TVA and canonical SI units", () => {
    const query = "market=ro&type=Industrial&min.clearHeightM=7&max.clearHeightM=9&attr.industrialKind=warehouse&attr.threePhase=yes&vat=excluded";
    const filters = parseFilters(new URLSearchParams(query), "ro");
    expect(parseFilters(new URLSearchParams(serializeFilters(filters)), "ro")).toEqual(filters);
    const property = listing("Industrial");
    property.terms.vat = { status: "excluded", rate: 21 };
    expect(searchListings([property], filters)).toHaveLength(1);
    expect(searchListings([property], { ...filters, attributes: { clearHeightM: { min: 9, max: null } } })).toEqual([]);
    expect(searchListings([{ ...property, details: { ...property.details, clearHeightM: null } } as Listing], filters)).toEqual([]);
  });
  it("filters office capacity, land utility availability and commercial activity", () => {
    const cases = [
      ["Office", "min.workstations=10&attr.officeClass=A"],
      ["Land", "min.areaSqm=750&attr.water=at-boundary"],
      ["Commercial", "attr.commercialKind=retail&attr.permittedActivity=comert"],
    ] as const;
    for (const [type, criteria] of cases) {
      const filters = parseFilters(new URLSearchParams(`type=${type}&${criteria}`), "ro");
      expect(searchListings([listing(type)], filters)).toHaveLength(1);
    }
  });
  it("rejects unknown, mismatched, conflicting and inverted attribute filters", () => {
    for (const query of [
      "min.areaSqm=1", "type=Land&min.bathrooms=1", "type=House&attr.elevator=yes",
      "type=Office&min.workstations=1.5", "type=Industrial&min.clearHeightM=9&max.clearHeightM=8",
      "type=Land&attr.water=water", "type=Land&min.water=1", "type=Land&min.areaSqm=1&attr.areaSqm=1",
      "type=Land&attr.__proto__=yes", "type=Land&attr.constructor=yes", "bedrooms=2",
    ]) expect(() => parseFilters(new URLSearchParams(query), "ro"), query).toThrow();
    expect(() => parseFilters(new URLSearchParams("rooms=2"), "us")).toThrow();
  });
  it("keeps old saved bedroom/bathroom URLs readable without conflating Romanian rooms with bedrooms", () => {
    expect(parseFilters(new URLSearchParams("beds=2&baths=1.5"), "ro")).toMatchObject({ rooms: 3, bedrooms: null, bathrooms: 1.5 });
    expect(parseFilters(new URLSearchParams("beds=2&baths=1.5"), "us")).toMatchObject({ rooms: null, bedrooms: 2, bathrooms: 1.5 });
    expect(searchListings([listing("Condo")], filtersForMarket("us"))).toEqual([]);
    expect(() => parseFilters(new URLSearchParams("market=us"), "ro")).toThrow();
  });
});
