"use client";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, HousePlus, LoaderCircle } from "lucide-react";
import type { Listing, Mode, PropertyType } from "@/lib/types";
import { listingMarket } from "@/lib/market";
import { fieldsFor, propertyTypes } from "@/lib/property-model";
import { useMarket, Localized } from "./market-provider";
import { listingInputSchema } from "@/lib/property-schema";
import { FieldInput, PropertyFields, readFields, visibleTerms } from "./property-fields";
import { api, useApp } from "./provider";
import { PhotoPicker } from "./photo-picker";
import type { PropertyImportDraft } from "@/lib/property-import-types";
const MapLocationPicker = dynamic(() => import("./map-location-picker"), { ssr: false, loading: () => <div className="location-picker-map map-loading"><Localized text="Loading location picker..."/></div> });

export function PropertyForm({ listing, imported, importingPhotos = false }: { listing?: Listing; imported?: {
  sourceUrl: string; draft: PropertyImportDraft; description?: string; apiBase?: "admin/storia-imports";
}; importingPhotos?: boolean }) {
  const { market, t } = useMarket();
  const initial = listing ?? imported?.draft;
  const recordMarket = listing ? listingMarket(listing) : imported ? "ro" : market;
  const metric = recordMarket === "ro";
  const [propertyType, setPropertyType] = useState<PropertyType>(initial?.type ?? "House");
  const [details, setDetails] = useState<Record<string, unknown>>(initial?.details ?? {});
  const drafts = useRef(new Map<PropertyType, Record<string, unknown>>());
  const [vatStatus, setVatStatus] = useState(initial?.terms.vat.status ?? (metric ? "unknown" : "not-applicable"));
  const router = useRouter();
  const { notify } = useApp();
  const [mode, setMode] = useState<Mode>(initial?.mode ?? "buy");
  const importedPhotos = imported?.draft.photos;
  const [photoState, setPhotoState] = useState({ source: importedPhotos, values: initial?.photos ?? [] });
  const photos = photoState.source === importedPhotos ? photoState.values : importedPhotos ?? photoState.values;
  const setPhotos = (values: string[]) => setPhotoState({ source: importedPhotos, values });
  const [location, setLocation] = useState<{ lat: number | null; lng: number | null }>({ lat: initial?.lat ?? null, lng: initial?.lng ?? null });
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <form className="form-stack listing-form" onSubmit={async e => {
    e.preventDefault();
    setError("");
    const form = new FormData(e.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "");
    const parsed = listingInputSchema.safeParse({
      schemaVersion: 2, market: recordMarket, mode, price: Number(form.get("price")),
      address: text("address"), city: text("city"), zip: text("zip"), neighborhood: text("neighborhood"),
      type: propertyType, ...location, photos, description: text("description"),
      highlights: text("highlights").split("\n").map(v => v.trim()).filter(Boolean),
      details: readFields(form, fieldsFor(propertyType, recordMarket), "details.", recordMarket),
      terms: {
        ...readFields(form, visibleTerms(propertyType, mode), "terms.", recordMarket),
        vat: { status: vatStatus, rate: metric && (vatStatus === "included" || vatStatus === "excluded") && text("vatRate") !== "" ? Number(form.get("vatRate")) : null },
      },
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = fieldsFor(propertyType, recordMarket).find(([key]) => key === issue?.path.at(-1));
      setError(issue ? `${field ? t(field[1].label) : issue.path.join(".")}: ${t(issue.message)}` : "Check the property details.");
      return;
    }
    setBusy(true);
    try {
      const result = await api<{ listing: Listing }>(listing ? `my-listings/${listing.id}` : imported ? imported.apiBase ?? "admin/property-imports" : "my-listings", listing ? "PUT" : "POST", {
        listing: parsed.data, confirmed: form.get("confirmed") === "on",
        ...(imported ? { sourceUrl: imported.sourceUrl } : {}),
      });
      notify(listing ? "Property updated." : "Your property is published.");
      router.push(result.listing.status === "active" ? `/homes/${result.listing.id}` : "/my-listings");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to save this property.");
    } finally { setBusy(false); }
  }}>
    {listing?.migration && <p className="callout">{t("Some details were generated while migrating this listing. Review them before saving.")}</p>}
    <fieldset className="form-section" disabled={busy}><legend>{t("The essentials")}</legend>
      <div className="form-row">
        <label>{t("Listing purpose")}<select value={mode} onChange={e => setMode(e.target.value === "rent" ? "rent" : "buy")}><option value="buy">{t("For sale")}</option><option value="rent">{t("For rent")}</option></select></label>
        <label>{t("Home type")}<select name="type" value={propertyType} onChange={event => {
          const value = propertyTypes.find(type => type === event.target.value);
          if (!value) return;
          drafts.current.set(propertyType, details);
          setDetails(drafts.current.get(value) ?? {});
          setPropertyType(value);
        }}>{propertyTypes.map(type => <option key={type} value={type}>{t(type)}</option>)}</select></label>
      </div>
      <label>{t(mode === "rent" ? metric ? "Monthly rent (\u20AC)" : "Monthly rent ($)" : metric ? "Asking price (\u20AC)" : "Asking price ($)")}<input name="price" type="number" min={0.01} max={1000000000} step={0.01} required defaultValue={initial?.price ?? ""}/></label>
      {metric && <div className="form-row"><label>{t("TVA treatment")}<select name="vatStatus" value={vatStatus} onChange={e => {
        const status = e.target.value;
        if (status === "included" || status === "excluded" || status === "exempt" || status === "not-applicable" || status === "unknown") setVatStatus(status);
      }}>{["unknown", "included", "excluded", "exempt", "not-applicable"].map(value => <option key={value} value={value}>{t(`TVA ${value}`)}</option>)}</select></label>
        <label>{t("TVA rate (%)")}<input name="vatRate" type="number" min={0} max={100} step="any"
          required={vatStatus === "included" || vatStatus === "excluded"} disabled={vatStatus !== "included" && vatStatus !== "excluded"} defaultValue={initial?.terms.vat.rate ?? ""}/></label></div>}
      <label>{t("Street address")}<input name="address" autoComplete="street-address" required minLength={5} maxLength={160} defaultValue={initial?.address ?? ""}/></label>
      <div className="form-row"><label>{t(metric ? "Locality / county" : "City and state")}<input name="city" autoComplete="address-level2" placeholder={t(metric ? "Bucure\u0219ti or Voluntari, Ilfov" : "Austin, TX")} required minLength={2} maxLength={120} defaultValue={initial?.city ?? ""}/></label>
        <label>{t(metric ? "Postal code" : "ZIP code")}<input name="zip" autoComplete="postal-code" inputMode="numeric" pattern={metric ? "[0-9]{6}" : "[0-9]{5}(-[0-9]{4})?"} required defaultValue={initial?.zip ?? ""}/></label></div>
      <label>{t("Neighborhood")}<input name="neighborhood" maxLength={120} defaultValue={initial?.neighborhood}/></label>
    </fieldset>
    <fieldset className="form-section" disabled={busy}><legend>{t("Property details")}</legend>
      <PropertyFields type={propertyType} market={recordMarket} values={details} onChange={(key, value) => setDetails(current => ({ ...current, [key]: value }))}/>
      {propertyType === "Land" && <p className="callout">{t("Planning designation, road access and utilities are poster-supplied, not verified. Check the land registry, planning certificate and permitted use with the relevant authorities. Intravilan does not guarantee building permission.")}</p>}
    </fieldset>
    <fieldset className="form-section" disabled={busy}><legend>{t("Listing terms")}</legend>
      <div className="property-fields-grid">{visibleTerms(propertyType, mode).map(([key, field]) =>
        <FieldInput key={key} name={`terms.${key}`} field={field} market={recordMarket}
          value={initial?.terms[key as keyof typeof initial.terms] ?? (field.kind === "select" ? "unknown" : null)}/>)}</div>
    </fieldset>
    <fieldset className="form-section" disabled={busy || uploading || importingPhotos}><legend>{t("Photos & description")}</legend>
      <PhotoPicker photos={photos} onChange={setPhotos} onBusyChange={setUploading} uploadEndpoint={imported ? `/api/${imported.apiBase ?? "admin/property-imports"}/photos` : undefined}/>
      <label>{t("Description")}<textarea name="description" rows={6} required minLength={20} maxLength={imported ? 4988 - imported.sourceUrl.length : 5000} defaultValue={listing?.description ?? imported?.description} placeholder={t("Describe the property, its condition, features and neighborhood.")}/></label>
      <label>{t("Highlights (one per line)")}<textarea name="highlights" rows={4} maxLength={971} defaultValue={listing?.highlights.join("\n")} placeholder={t("Private garden\nDedicated parking\nRecently renovated kitchen")}/></label>
    </fieldset>
    <fieldset className="form-section" disabled={busy}><legend>{t("Pin the location")}</legend>
      <p className="small muted">{t("Click the map or drag the pin to the property. Address lookup is not automatic. You can enter exact coordinates below.")}</p>
      <MapLocationPicker {...location} onChange={(lat, lng) => setLocation({ lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) })}/>
      <div className="form-row"><label>{t("Latitude")}<input type="number" min={-85} max={85} step="any" required value={location.lat ?? ""} onChange={e => setLocation({ ...location, lat: e.target.value === "" ? null : Number(e.target.value) })}/></label>
        <label>{t("Longitude")}<input type="number" min={-180} max={180} step="any" required value={location.lng ?? ""} onChange={e => setLocation({ ...location, lng: e.target.value === "" ? null : Number(e.target.value) })}/></label></div>
    </fieldset>
    <label className="checkbox-label posting-confirm"><input type="checkbox" name="confirmed" required/><span>{t("I am authorized to post this property and use these photos. I understand postings are unverified and this site does not process payments or rental applications.")}</span></label>
    {listing?.status === "withdrawn" && <p className="callout">{t("This property is withdrawn. Saving edits does not publish it again; use My properties to republish.")}</p>}
    {error && <p className="form-error" role="alert">{t(error)}</p>}
    <div className="editor-actions"><Link className="button" href="/my-listings">{t("Cancel")}</Link><button className="button primary" disabled={busy || uploading || importingPhotos}>{busy ? t("Saving...") : listing ? t("Save property") : t("Publish property")}<ArrowRight size={16}/></button></div>
  </form>;
}
function EditProperty({ id }: { id: string }) {
  const { t } = useMarket();
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api<{ listing: Listing }>(`my-listings/${id}`)
      .then(data => { if (active) setListing(data.listing); })
      .catch(e => { if (active) setError(e instanceof Error ? e.message : "Unable to load this property."); });
    return () => { active = false; };
  }, [id]);
  return error ? <p className="form-error" role="alert">{t(error)}</p> : listing ? <PropertyForm listing={listing}/> : <p className="page-loading">{t("Loading your property...")}</p>;
}
export function ListingEditor({ listingId }: { listingId?: string }) {
  const { t } = useMarket();
  const { user, loading, openAuth } = useApp();
  const signInRequested = useRef(false);
  useEffect(() => {
    if (!listingId && !loading && !user && !signInRequested.current) {
      signInRequested.current = true;
      openAuth();
    }
  }, [listingId, loading, user, openAuth]);
  return <main className="collection-page listing-editor-page"><Link href="/my-listings" className="text-button"><ArrowLeft size={15}/>{t("My properties")}</Link>
    <div className="eyebrow"><HousePlus size={16}/>{t("A NEW POSSIBILITY")}</div><h1>{listingId ? t("Refine your ") : t("Make room for ")}<span>{listingId ? t("property.") : t("someone new.")}</span></h1>
    <p className="collection-subtitle">{listingId ? t("Keep your details accurate and your photos up to date.") : t("Post a property for sale or rent. Every account can publish and manage its own properties.")}</p>
    {loading ? <LoaderCircle className="spin"/> : user ? listingId ? <EditProperty key={`${user.id}-${listingId}`} id={listingId}/> : <PropertyForm key={user.id}/> : <div className="empty-state"><h2>{t("Sign in to post a property.")}</h2><p>{t("User, broker and admin accounts can all post.")}</p><button className="button primary" onClick={openAuth}>{t("Sign in")}<ArrowRight size={16}/></button></div>}
  </main>;
}
