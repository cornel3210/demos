import type { Listing } from "./types";
import { translate } from "./translations";

export type Market = "us" | "ro";
export type Language = "en" | "ro";
export const marketSettings = {
  us: { market: "us", brand: "HomeAtlas", language: "en", currency: "USD", city: "Austin, TX", center: [-97.744, 30.284], zoom: 11.6 },
  ro: { market: "ro", brand: "Atlas Imobiliar", language: "ro", currency: "EUR", city: "București / Ilfov", center: [26.1025, 44.4268], zoom: 10.5 },
} as const;
export const listingMarket = (listing: { market?: Market }) => listing.market ?? "us";
export const numberLocale = (language: Language) => language === "ro" ? "ro-RO" : "en-US";
export function localize(text: string, market: Market, language: Language, values?: Record<string, unknown>) {
  const template = translate(text, language).replaceAll("HomeAtlas", marketSettings[market].brand);
  return translate(template, "en", values);
}
export function areaValue(listing: Pick<Listing, "market" | "details">) {
  const sqm = "areaSqm" in listing.details ? listing.details.areaSqm : listing.details.usableAreaSqm;
  return sqm === null ? null : listingMarket(listing) === "ro" ? sqm : sqm / 0.09290304;
}
export function areaLabel(listing: Pick<Listing, "market" | "details">, language: Language = "en") {
  return formatAreaValue(areaValue(listing), listingMarket(listing), language);
}
function formatAreaValue(value: number | null, market: Market, language: Language) {
  if (value === null) return translate("Not specified", language);
  return `${value.toLocaleString(numberLocale(language), { maximumFractionDigits: 2 })} ${market === "ro" ? "m²" : "sqft"}`;
}
export function plotAreaLabel(listing: Pick<Listing, "market" | "details">, language: Language = "en") {
  if (!("plotAreaSqm" in listing.details) || listing.details.plotAreaSqm === null) return null;
  const market = listingMarket(listing);
  return formatAreaValue(market === "ro" ? listing.details.plotAreaSqm : listing.details.plotAreaSqm / 0.09290304, market, language);
}
