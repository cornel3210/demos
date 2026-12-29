import type { Listing } from "./types";
import { isResidential, fieldsFor, displayNumber, propertyOptionLabel } from "./property-model";
import { numberLocale, type Language } from "./market";

export function accommodation(listing: Listing) {
  if (!isResidential(listing.type)) return null;
  const details = listing.details;
  return listing.market === "ro" && "rooms" in details && typeof details.rooms === "number" ? { count: details.rooms, label: "Rooms", suffix: " rooms" }
    : listing.market === "us" && "bedrooms" in details && typeof details.bedrooms === "number" ? { count: details.bedrooms, label: "Bedrooms", suffix: " beds" } : null;
}
export function propertyFacts(listing: Listing, language: Language, t: (text: string) => string): [string, string][] {
  const values: Record<string, unknown> = listing.details;
  return fieldsFor(listing.type, listing.market).flatMap(([key, field]): [string, string][] => {
    const value = values[key];
    if (value === undefined || value === null || value === "unknown")
      return field.required ? [[field.label, t("Not specified")]] : [];
    const unit = field.unit === "area" ? listing.market === "ro" ? "m²" : "sqft"
      : field.unit ? listing.market === "ro" ? "m" : "ft" : "";
    return [[field.label, typeof value === "number" ?
      `${displayNumber(value, field, listing.market).toLocaleString(numberLocale(language), { maximumFractionDigits: 2 })}${unit ? ` ${unit}` : ""}`
      : field.kind === "select" ? propertyOptionLabel(String(value), t) : String(value)]];
  });
}
