import { z } from "zod";
import { mediaUrlSchema } from "./profile";
import { allSampleListings as sampleListings, localSamplePhoto, samplePhotoSources } from "./listings";
import { detailsSchemas, importedDetailsSchemas, isResidential, termsSchema } from "./property-model";
import type { Listing } from "./types";

const samplePhotos = new Set(sampleListings.flatMap(listing => listing.photos));
export const propertyIdSchema = z.union([
  z.uuid(),
  z.string().refine(id => sampleListings.some(listing => listing.id === id), "Unknown sample property."),
]);
const propertyPhotoSchema = z.union([
  mediaUrlSchema,
  z.string().refine(url => samplePhotos.has(url) || [...samplePhotoSources.values()].includes(url), "Choose an uploaded property photo."),
]).transform(localSamplePhoto);
const common = {
  schemaVersion: z.literal(2),
  market: z.enum(["us", "ro"]),
  mode: z.enum(["buy", "rent"]),
  price: z.number().finite().positive().max(1000000000),
  address: z.string().trim().min(5).max(160),
  neighborhood: z.string().trim().max(120).default(""),
  city: z.string().trim().min(2).max(120),
  zip: z.string(),
  lat: z.number().finite().min(-85).max(85),
  lng: z.number().finite().min(-180).max(180),
  photos: z.array(propertyPhotoSchema).min(1, "Add at least one property photo.").max(12)
    .refine(p => new Set(p).size === p.length, "Each photo should appear only once."),
  description: z.string().trim().min(20).max(5000),
  highlights: z.array(z.string().trim().min(1).max(80)).max(12).default([]),
  terms: termsSchema,
};
const input = z.discriminatedUnion("type", [
  z.object({ ...common, type: z.literal("House"), details: detailsSchemas.House }).strict(),
  z.object({ ...common, type: z.literal("Condo"), details: detailsSchemas.Condo }).strict(),
  z.object({ ...common, type: z.literal("Studio"), details: detailsSchemas.Studio }).strict(),
  z.object({ ...common, type: z.literal("Townhouse"), details: detailsSchemas.Townhouse }).strict(),
  z.object({ ...common, type: z.literal("Land"), details: detailsSchemas.Land }).strict(),
  z.object({ ...common, type: z.literal("Office"), details: detailsSchemas.Office }).strict(),
  z.object({ ...common, type: z.literal("Commercial"), details: detailsSchemas.Commercial }).strict(),
  z.object({ ...common, type: z.literal("Industrial"), details: detailsSchemas.Industrial }).strict(),
]).superRefine((listing, context) => {
  const add = (path: (string | number)[], message: string) => context.addIssue({ code: "custom", path, message });
  if (!(listing.market === "ro" ? /^\d{6}$/ : /^\d{5}(-\d{4})?$/).test(listing.zip))
    add(["zip"], listing.market === "ro" ? "Enter a six-digit Romanian postal code." : "Enter a valid US ZIP code.");
  if (listing.type === "House" || listing.type === "Condo" || listing.type === "Studio" || listing.type === "Townhouse") {
    const key = listing.market === "ro" ? "rooms" : "bedrooms";
    const other = listing.market === "ro" ? "bedrooms" : "rooms";
    if (listing.details[key] === undefined) add(["details", key], listing.market === "ro" ? "Enter the number of rooms." : "Enter the number of bedrooms.");
    if (listing.details[other] !== undefined) add(["details", other], "Use rooms for Romania and bedrooms for the US.");
  }
  const d = listing.details;
  if ("floor" in d && d.floor !== null && d.buildingFloors !== null && d.floor > d.buildingFloors)
    add(["details", "floor"], "Floor cannot exceed the number of building floors.");
  if ("builtAreaSqm" in d && d.builtAreaSqm !== null && d.builtAreaSqm < d.usableAreaSqm)
    add(["details", "builtAreaSqm"], "Built area cannot be smaller than usable area.");
  if ("renovatedYear" in d && d.renovatedYear !== null && d.yearBuilt !== null && d.renovatedYear < d.yearBuilt)
    add(["details", "renovatedYear"], "Renovation year cannot precede construction year.");
  if ("gardenAreaSqm" in d && d.gardenAreaSqm !== null && d.gardenAreaSqm > d.plotAreaSqm)
    add(["details", "gardenAreaSqm"], "Garden area cannot exceed plot area.");
  if ("officeAreaSqm" in d && d.officeAreaSqm !== null && d.officeAreaSqm > d.usableAreaSqm)
    add(["details", "officeAreaSqm"], "Office area cannot exceed usable area.");
  const vat = listing.terms.vat;
  if ((!isResidential(listing.type) || listing.mode !== "rent") && listing.terms.petPolicy !== "unknown")
    add(["terms", "petPolicy"], "Pet policies apply only to residential rentals.");
  if (listing.mode !== "rent" && (listing.terms.deposit !== null || listing.terms.minimumLeaseMonths !== null || listing.terms.fees !== null))
    add(["terms"], "Rental costs apply only to rental listings.");
  if (listing.market === "us" && (vat.status !== "not-applicable" || vat.rate !== null))
    add(["terms", "vat"], "TVA applies only to Romanian listings.");
  if ((vat.status === "included" || vat.status === "excluded") ? vat.rate === null : vat.rate !== null)
    add(["terms", "vat", "rate"], "Enter a TVA rate only when TVA is included or excluded.");
});
export const listingInputSchema = z.preprocess(value => {
  if (value && typeof value === "object" && "type" in value && value.type === "Studio" && "details" in value &&
      value.details && typeof value.details === "object" && "market" in value) {
    const key = value.market === "ro" ? "rooms" : "bedrooms";
    if (!(key in value.details)) return { ...value, details: { ...value.details, [key]: value.market === "ro" ? 1 : 0 } };
  }
  return value;
}, input);
export type ListingInput = z.infer<typeof listingInputSchema>;
const importedCommon = {
  ...common, market: z.literal("ro"),
  price: common.price.nullable(), address: common.address.nullable(), city: common.city.nullable(),
  zip: z.string().regex(/^\d{6}$/, "Enter a six-digit Romanian postal code.").nullable(),
  lat: common.lat.nullable(), lng: common.lng.nullable(),
  photos: z.array(propertyPhotoSchema).max(12).refine(p => new Set(p).size === p.length, "Each photo should appear only once."),
  imported: z.object({ sourceUrl: z.url().max(1024), missingFields: z.array(z.string().max(100)).max(100) }).strict(),
};
export const importedListingInputSchema = z.discriminatedUnion("type", [
  z.object({ ...importedCommon, type: z.literal("House"), details: importedDetailsSchemas.House }).strict(),
  z.object({ ...importedCommon, type: z.literal("Condo"), details: importedDetailsSchemas.Condo }).strict(),
  z.object({ ...importedCommon, type: z.literal("Studio"), details: importedDetailsSchemas.Studio }).strict(),
  z.object({ ...importedCommon, type: z.literal("Townhouse"), details: importedDetailsSchemas.Townhouse }).strict(),
  z.object({ ...importedCommon, type: z.literal("Land"), details: importedDetailsSchemas.Land }).strict(),
  z.object({ ...importedCommon, type: z.literal("Office"), details: importedDetailsSchemas.Office }).strict(),
  z.object({ ...importedCommon, type: z.literal("Commercial"), details: importedDetailsSchemas.Commercial }).strict(),
  z.object({ ...importedCommon, type: z.literal("Industrial"), details: importedDetailsSchemas.Industrial }).strict(),
]).superRefine((listing, context) => {
  const add = (path: (string | number)[], message: string) => context.addIssue({ code: "custom", path, message });
  const d: Record<string, unknown> = listing.details;
  for (const [lesser, greater, message] of [
    ["floor", "buildingFloors", "Floor cannot exceed the number of building floors."],
    ["usableAreaSqm", "builtAreaSqm", "Built area cannot be smaller than usable area."],
    ["yearBuilt", "renovatedYear", "Renovation year cannot precede construction year."],
    ["gardenAreaSqm", "plotAreaSqm", "Garden area cannot exceed plot area."],
    ["officeAreaSqm", "usableAreaSqm", "Office area cannot exceed usable area."],
  ]) {
    const a = d[lesser], b = d[greater];
    if (typeof a === "number" && typeof b === "number" && a > b) add(["details", lesser], message);
  }
  if ("bedrooms" in d && d.bedrooms !== undefined) add(["details", "bedrooms"], "Use rooms for Romania and bedrooms for the US.");
  if ((!isResidential(listing.type) || listing.mode !== "rent") && listing.terms.petPolicy !== "unknown")
    add(["terms", "petPolicy"], "Pet policies apply only to residential rentals.");
  if (listing.mode !== "rent" && (listing.terms.deposit !== null || listing.terms.minimumLeaseMonths !== null || listing.terms.fees !== null))
    add(["terms"], "Rental costs apply only to rental listings.");
  const vat = listing.terms.vat;
  if ((vat.status === "included" || vat.status === "excluded") ? vat.rate === null : vat.rate !== null)
    add(["terms", "vat", "rate"], "Enter a TVA rate only when TVA is included or excluded.");
});
export type ImportedListingInput = z.infer<typeof importedListingInputSchema>;
export function listingPayload(listing: ListingInput | ImportedListingInput | Listing) {
  return Object.fromEntries([...Object.keys(common), "type", "details"].map(key => [key, listing[key as keyof ListingInput]]));
}
export const migrationSchema = z.object({ generatedFields: z.array(z.string()) }).strict();
export function storedListingPayload(raw: unknown) {
  const envelope = z.object({ migration: migrationSchema.optional(), imported: importedCommon.imported.optional() }).passthrough().parse(raw);
  const { migration, ...payload } = envelope;
  return { ...(envelope.imported ? importedListingInputSchema.parse(payload) : listingInputSchema.parse(payload)),
    ...(migration ? { migration } : {}) };
}
