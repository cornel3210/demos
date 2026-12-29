import { HttpError } from "./http";
import { requireOwnedImages } from "./media";
import { importedListingInputSchema, listingInputSchema, type ImportedListingInput, type ListingInput } from "./property-schema";
import { importSource } from "./property-import-source";
import type { Records } from "./records";
import { fieldsFor } from "./property-model";
import type { PropertyImportDraft } from "./property-import-types";

export function importedDraftInput(sourceUrl: string, draft: PropertyImportDraft, description: string) {
  const details = { ...draft.details };
  for (const [key, field] of fieldsFor(draft.type, "ro"))
    if (field.required && details[key] === undefined) details[key] = null;
  const payload = {
    ...draft, schemaVersion: 2, description, highlights: [], details,
    price: draft.price ?? null, address: draft.address ?? null, city: draft.city ?? null, zip: draft.zip ?? null,
    lat: draft.lat ?? null, lng: draft.lng ?? null,
  };
  const strict = listingInputSchema.safeParse(payload);
  return importedListingInputSchema.parse({ ...payload, imported: {
    sourceUrl, missingFields: strict.success ? [] : [...new Set(strict.error.issues.map(issue => issue.path.join(".")))],
  } });
}

export async function publishImportedProperty(connection: Records, ownerId: string, sourceUrl: string,
  input: ListingInput | ImportedListingInput, audit: (action: string, target: string) => Promise<void>, sourceIdentity = importSource,
  allowUnknown = false) {
  const source = sourceIdentity(sourceUrl);
  if (input.market !== "ro") throw new HttpError(400, `${new URL(source.sourceUrl).hostname.replace(/^www\./, "")} imports must use the Romanian market and EUR.`);
  const payload = { ...input, description: `${input.description}\n\nSource: ${source.sourceUrl}` };
  const listing = allowUnknown ? importedListingInputSchema.parse(payload) : listingInputSchema.parse(payload);
  if ("imported" in listing && listing.imported.sourceUrl !== source.sourceUrl)
    throw new HttpError(400, "The imported source metadata does not match the property.");
  await connection.operation(async store => {
    await requireOwnedImages(listing.photos, ownerId);
    for (const photo of listing.photos) {
      if (!await store.get("audit", { subject: ownerId, action: "import-transformed-photo", target: photo }))
        throw new HttpError(400, "Every imported photo must be transformed. Upload it through the import review form.");
    }
    const now = new Date().toISOString();
    const inserted = await store.insert("property_listings", {
      id: source.listingId, owner_id: ownerId, payload: JSON.stringify(listing), status: "active", created_at: now, updated_at: now,
    }, true);
    if (!inserted) throw new HttpError(409, "This source listing has already been imported. Open My properties to manage it.");
    await store.update("property_import_items", { id: source.listingId, owner_id: ownerId }, { status: "published", updated_at: now });
    await audit("import-property", source.sourceUrl);
  });
  return source.listingId;
}
