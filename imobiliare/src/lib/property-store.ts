import { z } from "zod";
import { records } from "./persistence";
import type { RecordRow } from "./records";
import { allSampleListings, listings, romanianListings } from "./listings";
import { marketConfig } from "./market-config";
import { listingMarket } from "./market";
import { profileDetailsSchema } from "./profile";
import { listingInputSchema, listingPayload, storedListingPayload } from "./property-schema";
import type { Listing, PublicProfile } from "./types";
import { HttpError } from "./http";

const rowSchema = z.object({
  id: z.string(), owner_id: z.string(), payload: z.string(),
  status: z.enum(["active", "withdrawn"]), created_at: z.string(),
  owner_name: z.string(), owner_bio: z.string(),
  owner_role: z.enum(["admin", "broker", "user"]), owner_profile: z.string(),
  sample_id: z.string().nullable(),
});
const demoListings = () => marketConfig().market === "ro" ? romanianListings : listings;
async function joined(row: RecordRow): Promise<Listing | undefined> {
  const connection = await records();
  const owner = await connection.get("users", { id: row.owner_id });
  if (!owner) return undefined;
  const sample = await connection.get("assigned_sample_properties", { listing_id: row.id });
  return listingFromRow({ ...row, owner_name: owner.name, owner_bio: owner.bio, owner_role: owner.role,
    owner_profile: owner.profile_details, sample_id: sample?.listing_id ?? null });
}

function listingFromRow(value: unknown): Listing {
  const row = rowSchema.parse(value);
  const data = storedListingPayload(JSON.parse(row.payload));
  const profile = profileDetailsSchema.parse(JSON.parse(row.owner_profile));
  const owner: PublicProfile = {
    id: row.owner_id, name: row.owner_name, role: row.owner_role,
    avatarUrl: profile.avatarUrl, headline: profile.headline, bio: row.owner_bio,
    website: profile.website, languages: profile.languages, company: profile.company,
    licenseNumber: profile.licenseNumber, licenseRegion: profile.licenseRegion,
    serviceAreas: profile.serviceAreas, specialties: profile.specialties, yearsExperience: profile.yearsExperience,
  };
  return {
    ...data, id: row.id, status: row.status, owner, isSample: row.sample_id !== null,
    daysListed: Math.max(0, Math.floor((Date.now() - Date.parse(row.created_at)) / 86400000)),
    tag: row.sample_id === null ? "Community posting" : "Sample property", broker: profile.company || row.owner_name,
  };
}

export async function publicInventory(): Promise<Listing[]> {
  const connection = await records();
  const postings = (await Promise.all((await connection.all("property_listings", { where: { status: "active" }, order: [["created_at", "desc"], ["id", "asc"]] })).map(joined))).filter((listing): listing is Listing => !!listing);
  const assigned = new Set((await connection.all("assigned_sample_properties")).map(row => String(row.listing_id)));
  return [
    ...demoListings().filter(listing => !assigned.has(listing.id)),
    ...postings.filter(listing => listingMarket(listing) === marketConfig().market),
  ];
}
export async function publicListing(id: string): Promise<Listing | undefined> {
  const connection = await records();
  const assigned = await connection.get("assigned_sample_properties", { listing_id: id });
  const demo = !assigned && allSampleListings.find(l => l.id === id && l.status === "active");
  if (demo) return demo;
  const row = await connection.get("property_listings", { id, status: "active" });
  return row ? joined(row) : undefined;
}
export async function ownedListings(userId: string): Promise<Listing[]> {
  return (await Promise.all((await (await records()).all("property_listings", { where: { owner_id: userId }, order: [["created_at", "desc"], ["id", "asc"]] })).map(joined))).filter((listing): listing is Listing => !!listing);
}
export async function ownedListing(id: string, userId: string): Promise<Listing | undefined> {
  const row = await (await records()).get("property_listings", { id, owner_id: userId });
  return row ? joined(row) : undefined;
}

export async function assignSampleProperties(userId: string, audit: (action: string, target: string) => void | Promise<void>) {
  return (await (await records()).operation(async connection => {
    if (!(await connection.get("users", { id: userId }))) throw new HttpError(404, "Account not found.");
    for (const listing of demoListings()) {
      const existing = await connection.get("property_listings", { id: listing.id });
      if (existing && existing.owner_id !== userId) throw new HttpError(409, "A sample property already belongs to another account.");
    }
    let assigned = 0;
    for (const listing of demoListings()) {
      if ((await connection.get("property_listings", { id: listing.id }))) continue;
      const payload = listingInputSchema.parse(listingPayload(listing));
      const now = new Date().toISOString();
      const created = new Date(Date.now() - listing.daysListed * 86400000).toISOString();
      await connection.insert("assigned_sample_properties", { listing_id: listing.id }, true);
      await connection.insert("property_listings", { id: listing.id, owner_id: userId, payload: JSON.stringify(payload), status: listing.status, created_at: created, updated_at: now });
      (await audit("assign-sample-property", listing.id));
      assigned++;
    }
    return { assigned, total: demoListings().length };
  }));
}
