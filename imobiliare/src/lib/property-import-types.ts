import type { ListingTerms, PropertyType } from "./property-model";
import type { Mode } from "./types";

export type PropertyImportDraft = {
  market: "ro"; type: PropertyType; mode: Mode;
  price?: number; address?: string; city?: string; zip?: string; neighborhood?: string;
  lat?: number; lng?: number;
  details: Record<string, unknown>; terms: ListingTerms; photos: string[];
};
export type PropertyImportPreview = {
  sourceUrl: string; sourceId: string; listingId: string; existing: boolean;
  draft?: PropertyImportDraft; warnings: string[]; missing: string[];
  photoCount: number;
};
export const importedPhotoTransform = { yaw: 15, pitch: -4 } as const;
export const storiaImportBatchSize = 10_000;
export type PropertyImportBrowserStatus = {
  id: string; expiresAt: number; currentUrl: string | null;
  state: "browse" | "listing" | "blocked" | "loading" | "ambiguous";
};
export type PropertyImportBrowserCapture = { captureId: string; preview: PropertyImportPreview };

export function isPropertySearchUrl(value: string | null | undefined) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      ["imobiliare.ro", "www.imobiliare.ro"].includes(url.hostname) &&
      /^\/(?:vanzare|inchiriere|inchirieri)-[a-z0-9-]+(?:\/[a-z0-9-]+)*\/?$/.test(url.pathname);
  } catch { return false; }
}
export function isStoriaSearchUrl(value: string | null | undefined) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      ["storia.ro", "www.storia.ro"].includes(url.hostname) &&
      /^\/ro\/rezultate\/(?:vanzare|inchiriere)\/[a-z0-9,-]+\/[a-z0-9-]+(?:\/[a-z0-9-]+)*\/?$/.test(url.pathname);
  } catch { return false; }
}
export type PropertyImportRun = {
  id: string; status: "running" | "paused" | "blocked" | "completed" | "stopped";
  searchUrl: string; imported: number; published: number; review: number; duplicates: number;
  message: string; currentUrl: string; active: boolean; limit: number;
};
export type PropertyImportReview = { id: string; preview: PropertyImportPreview; description: string; error?: string };
