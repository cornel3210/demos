import { z } from "zod";
import { defaultTerms, fieldsFor, isResidential, propertyVariantSchema } from "./property-model";

const legacySchema = z.object({
  market: z.enum(["us", "ro"]).optional(),
  mode: z.enum(["buy", "rent"]), price: z.number().finite().positive(),
  address: z.string(), neighborhood: z.string(), city: z.string(), zip: z.string(),
  beds: z.number().int().nonnegative(), baths: z.number().nonnegative(), sqft: z.number().nonnegative(),
  type: z.enum(["House", "Condo", "Townhouse", "Land"]),
  lat: z.number(), lng: z.number(), photos: z.array(z.string()), description: z.string(), highlights: z.array(z.string()),
  yearBuilt: z.number(), lot: z.string(), hoa: z.number().nullable(), parking: z.number(),
  pets: z.enum(["Cats & dogs welcome", "Cats welcome", "Contact manager"]),
  available: z.string().nullable(), fees: z.string().nullable(),
  landDetails: z.object({
    areaSqm: z.number(), designation: z.enum(["intravilan", "extravilan", "unknown"]),
    use: z.enum(["residential", "agricultural", "commercial", "unknown"]),
    frontageM: z.number().nullable(), utilities: z.array(z.enum(["electricity", "water", "gas", "sewer"])),
    access: z.enum(["public-road", "private-road", "unknown"]),
  }).optional(),
});
export type LegacyListing = z.infer<typeof legacySchema> & {
  id: string; tag: string; daysListed: number; broker: string; status: "active" | "withdrawn"; isSample?: boolean;
};
export function migrateLegacyInput(raw: unknown) {
  const old = legacySchema.parse(raw);
  const market = old.market ?? "us";
  const usableAreaSqm = old.sqft * 0.09290304;
  const match = old.lot.match(/([\d.]+)\s*(acres?|m²|sqm|sqft|sq ft)/i);
  const plotAreaSqm = match ? Number(match[1]) * (/acre/i.test(match[2]) ? 4046.8564224 : /sq\s*ft/i.test(match[2]) ? 0.09290304 : 1)
    : market === "ro" ? 250 : 500;
  const source = old.type === "Land" ? {
    ...old.landDetails, electricity: old.landDetails?.utilities.includes("electricity") ? "connected" : "unknown",
    water: old.landDetails?.utilities.includes("water") ? "connected" : "unknown",
    gas: old.landDetails?.utilities.includes("gas") ? "connected" : "unknown",
    sewer: old.landDetails?.utilities.includes("sewer") ? "connected" : "unknown",
  } : {
    usableAreaSqm, bathrooms: old.baths, yearBuilt: old.yearBuilt,
    parkingSpaces: old.parking, ...(market === "ro" ? { rooms: old.beds + 1 } : { bedrooms: old.beds }),
    builtAreaSqm: Math.round(usableAreaSqm * 1.2 * 100) / 100,
    condition: "good", construction: "brick", furnishing: old.mode === "rent" ? "furnished" : "unfurnished",
    heating: market === "ro" ? "gas-boiler" : "electric", cooling: "air-conditioning",
    kitchens: 1, equippedKitchen: "yes", electricity: "connected", water: "connected",
    sewer: "connected", gas: "connected", internet: "connected",
    ...(old.type === "Condo" ? {
      apartmentKind: "standard", floor: 2, buildingFloors: 6, elevator: "yes",
      layout: "detached-layout", comfort: "1", balconies: 1, balconyAreaSqm: 6,
    } : {
      houseKind: old.type === "Townhouse" ? "terraced" : "detached", plotAreaSqm,
      gardenAreaSqm: Math.max(0, plotAreaSqm - usableAreaSqm / 2),
      levels: 2, basement: "no", attic: "no", access: "public-road", roadSurface: "paved", fenced: "yes",
    }),
  };
  // The legacy utility array has no place in the typed v2 land model.
  const details = old.type === "Land" ? Object.fromEntries(Object.entries(source).filter(([key]) => key !== "utilities")) : source;
  const variant = propertyVariantSchema.parse({ type: old.type, details });
  const retained = new Set(["usableAreaSqm", "bathrooms", "yearBuilt", "parkingSpaces", "bedrooms",
    ...(old.landDetails ? Object.keys(old.landDetails).filter(key => key !== "utilities") : []),
    ...["electricity", "water", "gas", "sewer"].filter(key => old.type === "Land" && old.landDetails?.utilities.includes(key as "electricity" | "water" | "gas" | "sewer"))]);
  return {
    schemaVersion: 2 as const, market, mode: old.mode, price: old.price,
    address: old.address, neighborhood: old.neighborhood, city: old.city, zip: old.zip,
    lat: old.lat, lng: old.lng, photos: old.photos, description: old.description, highlights: old.highlights,
    ...variant,
    terms: { ...defaultTerms(market), hoaMonthly: old.hoa, available: old.available, fees: old.fees,
      petPolicy: old.mode !== "rent" || !isResidential(old.type) ? "unknown" as const
        : old.pets === "Cats & dogs welcome" ? "cats-and-dogs" as const : old.pets === "Cats welcome" ? "cats" as const : "unknown" as const },
    migration: { generatedFields: fieldsFor(old.type, market).filter(([key]) => !retained.has(key)).map(([key]) => key) },
  };
}
export function migrateLegacySample(old: LegacyListing) {
  return { ...migrateLegacyInput(old), id: old.id, tag: old.tag, daysListed: old.daysListed,
    broker: old.broker, status: old.status, isSample: old.isSample };
}
