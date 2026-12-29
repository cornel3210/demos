import { z } from "zod";

export const propertyTypes = ["House", "Condo", "Studio", "Townhouse", "Land", "Office", "Commercial", "Industrial"] as const;
export type PropertyType = typeof propertyTypes[number];
export const isResidential = (type: PropertyType) => ["House", "Condo", "Studio", "Townhouse"].includes(type);
export function propertyOptionLabel(value: string, t: (text: string) => string) {
  const translated = t(value);
  return translated !== value ? translated : value === "unknown" ? "Not specified"
    : value.replace(/-/g, " ").replace(/^[a-z]/, character => character.toUpperCase());
}
type Unit = "area" | "length" | "height";
type FieldOptions = { unit?: Unit; integer?: boolean; step?: number; market?: "ro" | "us" };
const numberSchema = (min: number, max: number, options: FieldOptions = {}) => {
  const schema = z.number().finite().min(min).max(max);
  return options.integer ? schema.int() : options.step ? schema.multipleOf(options.step) : schema;
};
const number = (label: string, min: number, max: number, options: FieldOptions = {}) => ({
  label, kind: "number" as const, min, max, ...options, schema: numberSchema(min, max, options).nullable().default(null),
});
const requiredNumber = (label: string, min: number, max: number, options: FieldOptions = {}) => ({
  ...number(label, min, max, options), required: true, schema: numberSchema(min, max, options),
});
const count = (label: string, min: number, market: "ro" | "us") => ({
  ...number(label, min, 100, { integer: true, market }), required: true,
  schema: z.number().int().min(min).max(100).optional(),
});
const choice = <const T extends readonly [string, ...string[]]>(label: string, choices: T) => ({
  label, kind: "select" as const, choices, schema: z.enum(choices).default(choices[0]),
});
const yesNo = (label: string) => choice(label, ["unknown", "yes", "no"]);
const utility = (label: string) => choice(label, ["unknown", "connected", "at-boundary", "nearby", "unavailable"]);
const utilities = {
  electricity: utility("Electricity"), water: utility("Water"), gas: utility("Gas"),
  sewer: utility("Sewer"), internet: utility("Internet"),
};
const building = {
  usableAreaSqm: requiredNumber("Usable interior area", 0.1, 10000000, { unit: "area" }),
  builtAreaSqm: number("Built area", 0.1, 10000000, { unit: "area" }),
  bathrooms: requiredNumber("Bathrooms", 0, 100, { step: 0.5 }),
  yearBuilt: number("Year built", 1600, new Date().getFullYear() + 2, { integer: true }),
  renovatedYear: number("Year renovated", 1600, new Date().getFullYear() + 2, { integer: true }),
  condition: choice("Condition", ["unknown", "new", "good", "renovated", "needs-renovation", "unfinished", "under-construction"]),
  construction: choice("Construction structure", ["unknown", "brick", "reinforced-concrete", "wood", "steel", "stone", "mixed"]),
  furnishing: choice("Furnishing", ["unknown", "unfurnished", "partly-furnished", "furnished"]),
  heating: choice("Heating", ["unknown", "gas-boiler", "district", "electric", "heat-pump", "wood", "other", "none"]),
  cooling: choice("Cooling", ["unknown", "air-conditioning", "central-air", "none"]),
  insulation: choice("Insulation", ["unknown", "external", "internal", "both", "none"]),
  windows: choice("Windows", ["unknown", "double-glazed", "triple-glazed", "single-glazed"]),
  energyClass: choice("Energy class", ["unknown", "A+", "A", "B", "C", "D", "E", "F", "G"]),
  seismicRisk: choice("Declared seismic risk", ["unknown", "not-assessed", "RsI", "RsII", "RsIII", "RsIV"]),
  orientation: choice("Orientation", ["unknown", "north", "south", "east", "west", "multiple"]),
  parkingSpaces: number("Parking spaces", 0, 1000, { integer: true }),
  garageSpaces: number("Garage spaces", 0, 1000, { integer: true }),
  ceilingHeightM: number("Ceiling height", 1, 100, { unit: "height" }),
  ...utilities,
};
const residence = {
  ...building,
  bathrooms: requiredNumber("Bathrooms", 0.5, 100, { step: 0.5 }),
  rooms: count("Rooms", 1, "ro"), bedrooms: count("Bedrooms", 0, "us"),
  kitchens: number("Kitchens", 0, 20, { integer: true }),
  balconies: number("Balconies", 0, 20, { integer: true }),
  balconyAreaSqm: number("Balcony area", 0, 10000, { unit: "area" }),
  terraces: number("Terraces", 0, 20, { integer: true }),
  terraceAreaSqm: number("Terrace area", 0, 10000, { unit: "area" }),
  equippedKitchen: yesNo("Equipped kitchen"),
};
const apartment = {
  ...residence,
  apartmentKind: choice("Apartment subtype", ["unknown", "standard", "penthouse", "duplex", "loft"]),
  floor: number("Floor", -5, 200, { integer: true }),
  buildingFloors: number("Building floors", 0, 200, { integer: true }),
  layout: choice("Layout", ["unknown", "detached-layout", "semi-detached-layout", "circular-layout", "open-plan"]),
  comfort: choice("Comfort class", ["unknown", "luxury", "1", "2", "3"]),
  elevator: yesNo("Elevator"),
};
const house = {
  ...residence,
  houseKind: choice("House subtype", ["unknown", "detached", "villa", "semi-detached", "duplex", "terraced"]),
  plotAreaSqm: requiredNumber("Plot area", 0.1, 1000000000, { unit: "area" }),
  gardenAreaSqm: number("Garden area", 0, 1000000000, { unit: "area" }),
  levels: number("Building levels", 1, 100, { integer: true }),
  basement: yesNo("Basement"), attic: yesNo("Attic"),
  frontageM: number("Road frontage", 0.1, 100000, { unit: "length" }),
  access: choice("Road access", ["unknown", "public-road", "private-road", "easement", "no-access"]),
  roadSurface: choice("Road surface", ["unknown", "paved", "gravel", "unpaved"]),
  fenced: yesNo("Fenced"),
};
const land = {
  areaSqm: requiredNumber("Land area", 0.1, 1000000000, { unit: "area" }),
  designation: choice("Planning designation", ["unknown", "intravilan", "extravilan"]),
  use: choice("Land use", ["unknown", "residential", "agricultural", "commercial", "industrial", "forest", "mixed"]),
  setting: choice("Setting", ["unknown", "urban", "rural"]),
  frontageM: number("Road frontage", 0.1, 100000, { unit: "length" }),
  depthM: number("Plot depth", 0.1, 100000, { unit: "length" }),
  streetFronts: number("Street frontages", 0, 10, { integer: true }),
  roadWidthM: number("Access road width", 0.1, 1000, { unit: "length" }),
  access: house.access, roadSurface: house.roadSurface, fenced: house.fenced,
  shape: choice("Plot shape", ["unknown", "rectangular", "irregular"]),
  slope: choice("Terrain slope", ["unknown", "flat", "gentle", "steep"]),
  cadastralRegistration: yesNo("Cadastral registration"),
  planningCertificate: yesNo("Planning certificate"),
  buildingPermit: yesNo("Building permit"),
  coveragePercent: number("Maximum land coverage (POT %)", 0, 100),
  floorAreaRatio: number("Floor area ratio (CUT)", 0, 20),
  ...utilities,
};
const business = {
  ...building,
  floor: apartment.floor, buildingFloors: apartment.buildingFloors, elevator: apartment.elevator,
  sanitaryFacilities: choice("Sanitary facilities", ["unknown", "private", "shared", "none"]),
  accessible: yesNo("Accessible entrance"), security: yesNo("Security system"),
  separateEntrance: yesNo("Separate entrance"),
};
const office = {
  ...business,
  officeKind: choice("Office subtype", ["unknown", "business-center", "standalone", "converted-apartment", "coworking"]),
  officeClass: choice("Office class", ["unknown", "A", "B", "C"]),
  officeRooms: number("Office rooms", 1, 1000, { integer: true }),
  workstations: number("Workstations", 1, 100000, { integer: true }),
  layout: choice("Layout", ["unknown", "open-plan", "partitioned", "mixed"]),
  reception: yesNo("Reception"), meetingRooms: number("Meeting rooms", 0, 1000, { integer: true }),
  kitchenette: yesNo("Kitchenette"), backupPower: yesNo("Backup power"),
};
const commercial = {
  ...business,
  commercialKind: choice("Commercial subtype", ["unknown", "retail", "restaurant", "showroom", "hospitality", "medical", "other"]),
  frontageM: number("Street frontage", 0.1, 100000, { unit: "length" }),
  displayWindowM: number("Display window width", 0, 10000, { unit: "length" }),
  streetEntrance: yesNo("Street entrance"), ventilation: yesNo("Ventilation"),
  exhaust: yesNo("Exhaust system"), loadingAccess: yesNo("Loading access"),
  permittedActivity: zText("Declared permitted activity"),
};
function zText(label: string) {
  return { label, kind: "text" as const, schema: z.string().trim().max(200).nullable().default(null) };
}
const industrial = {
  ...building,
  industrialKind: choice("Industrial subtype", ["unknown", "warehouse", "factory", "logistics", "workshop", "cold-storage"]),
  plotAreaSqm: number("Plot area", 0.1, 1000000000, { unit: "area" }),
  officeAreaSqm: number("Office area", 0, 10000000, { unit: "area" }),
  clearHeightM: number("Clear height", 0.1, 100, { unit: "height" }),
  loadingDocks: number("Loading docks", 0, 1000, { integer: true }),
  loadingDoors: number("Loading doors", 0, 1000, { integer: true }),
  doorHeightM: number("Loading door height", 0.1, 100, { unit: "height" }),
  floorLoadKgSqm: number("Floor load capacity (kg/m2)", 0, 1000000),
  powerKva: number("Electrical capacity (kVA)", 0, 1000000),
  threePhase: yesNo("Three-phase power"), truckAccess: yesNo("Truck access"),
  turningYard: yesNo("Truck turning yard"), fireSafety: yesNo("Fire safety authorization"),
  temperatureControlled: yesNo("Temperature controlled"),
  sanitaryFacilities: business.sanitaryFacilities, security: business.security,
  permittedActivity: commercial.permittedActivity,
  access: house.access, roadSurface: house.roadSurface,
};
export const propertyFields = {
  House: house, Condo: apartment, Studio: apartment, Townhouse: house,
  Land: land, Office: office, Commercial: commercial, Industrial: industrial,
};
type Fields = Record<string, { schema: z.ZodType }>;
function schemaFor<T extends Fields>(fields: T) {
  const shape = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.schema]));
  return z.object(shape as { [K in keyof T]: T[K]["schema"] }).strict();
}
export const detailsSchemas = {
  House: schemaFor(house), Condo: schemaFor(apartment), Studio: schemaFor(apartment), Townhouse: schemaFor(house),
  Land: schemaFor(land), Office: schemaFor(office), Commercial: schemaFor(commercial), Industrial: schemaFor(industrial),
};
const importedBuilding = {
  usableAreaSqm: building.usableAreaSqm.schema.nullable(),
  bathrooms: building.bathrooms.schema.nullable(),
};
const importedResidence = {
  ...importedBuilding, bathrooms: residence.bathrooms.schema.nullable(),
  rooms: residence.rooms.schema.nullable(), bedrooms: residence.bedrooms.schema.nullable(),
};
export const importedDetailsSchemas = {
  House: detailsSchemas.House.extend({ ...importedResidence, plotAreaSqm: house.plotAreaSqm.schema.nullable() }),
  Condo: detailsSchemas.Condo.extend(importedResidence),
  Studio: detailsSchemas.Studio.extend(importedResidence),
  Townhouse: detailsSchemas.Townhouse.extend({ ...importedResidence, plotAreaSqm: house.plotAreaSqm.schema.nullable() }),
  Land: detailsSchemas.Land.extend({ areaSqm: land.areaSqm.schema.nullable() }),
  Office: detailsSchemas.Office.extend(importedBuilding),
  Commercial: detailsSchemas.Commercial.extend(importedBuilding),
  Industrial: detailsSchemas.Industrial.extend(importedBuilding),
};
export type ImportedPropertyDetailsByType = { [K in PropertyType]: z.infer<typeof importedDetailsSchemas[K]> };
export const propertyVariantSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("House"), details: detailsSchemas.House }),
  z.object({ type: z.literal("Condo"), details: detailsSchemas.Condo }),
  z.object({ type: z.literal("Studio"), details: detailsSchemas.Studio }),
  z.object({ type: z.literal("Townhouse"), details: detailsSchemas.Townhouse }),
  z.object({ type: z.literal("Land"), details: detailsSchemas.Land }),
  z.object({ type: z.literal("Office"), details: detailsSchemas.Office }),
  z.object({ type: z.literal("Commercial"), details: detailsSchemas.Commercial }),
  z.object({ type: z.literal("Industrial"), details: detailsSchemas.Industrial }),
]);
export type PropertyDetailsByType = { [K in PropertyType]: z.infer<typeof detailsSchemas[K]> };
export type PropertyField = {
  label: string; kind: "number" | "select" | "text"; unit?: Unit; min?: number; max?: number;
  integer?: boolean; step?: number; required?: boolean; choices?: readonly string[]; market?: "us" | "ro"; maxLength?: number;
};
export function fieldsFor(type: PropertyType, market: "us" | "ro"): [string, PropertyField][] {
  return Object.entries(propertyFields[type]).filter(([, field]) => !("market" in field) || field.market === market);
}
export function fieldUnit(field: PropertyField, market: "us" | "ro") {
  return field.unit === "area" ? market === "ro" ? "m²" : "sq ft" : field.unit ? market === "ro" ? "m" : "ft" : "";
}
export function displayNumber(value: number, field: PropertyField, market: "us" | "ro") {
  return market === "ro" || !field.unit ? value : value / (field.unit === "area" ? 0.09290304 : 0.3048);
}
export function storedNumber(value: number, field: PropertyField, market: "us" | "ro") {
  return market === "ro" || !field.unit ? value : value * (field.unit === "area" ? 0.09290304 : 0.3048);
}
export const termsFields = {
  negotiable: yesNo("Negotiable price"),
  commissionPercent: number("Agency commission (%)", 0, 100),
  available: zText("Availability"), fees: { ...zText("Additional rental costs"), maxLength: 1000, schema: z.string().trim().max(1000).nullable().default(null) },
  hoaMonthly: number("Monthly association charges", 0, 100000),
  deposit: number("Security deposit", 0, 1000000000),
  minimumLeaseMonths: number("Minimum lease (months)", 1, 1200, { integer: true }),
  petPolicy: choice("Pet policy", ["unknown", "cats-and-dogs", "cats", "no-pets", "on-request"]),
};
export const termsSchema = schemaFor(termsFields).extend({
  vat: z.object({
    status: z.enum(["included", "excluded", "exempt", "not-applicable", "unknown"]),
    rate: z.number().finite().min(0).max(100).nullable(),
  }).strict(),
}).strict();
export type ListingTerms = z.infer<typeof termsSchema>;
export const defaultTerms = (market: "ro" | "us"): ListingTerms => termsSchema.parse({
  vat: { status: market === "ro" ? "unknown" : "not-applicable", rate: null },
});
