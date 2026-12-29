"use client";
import type { Profile } from "@/lib/types";
import { PhotoPicker } from "./photo-picker";
import { useMarket, Localized } from "./market-provider";
export function ProfileFields({ profile, onChange, professional = false, onBusyChange }: {
    profile: Profile;
    onChange: (profile: Profile) => void;
    professional?: boolean;
    onBusyChange?: (busy: boolean) => void;
}) {
    const { market, t } = useMarket();
    const currency = profile.budgetCurrency ?? "USD";
    return <>
    <fieldset className="form-section"><legend><Localized text={"Your public introduction"}/></legend>
    <p className="small muted"><Localized text={"Your name, photo and introduction appear with properties you post. Other account details remain private."}/></p>
    <PhotoPicker single photos={profile.avatarUrl ? [profile.avatarUrl] : []} onChange={photos => onChange({ ...profile, avatarUrl: photos[0] ?? "" })} onBusyChange={onBusyChange}/>
    <label><Localized text={"Full name"}/><input required minLength={2} maxLength={80} autoComplete="name" value={profile.name} onChange={e => onChange({ ...profile, name: e.target.value })}/></label>
    <label><Localized text={"Headline"}/><input maxLength={120} placeholder={t("Local homeowner, investor or neighborhood specialist")} value={profile.headline} onChange={e => onChange({ ...profile, headline: e.target.value })}/></label>
    <label><Localized text={"About"}/><textarea rows={4} maxLength={1000} value={profile.bio} onChange={e => onChange({ ...profile, bio: e.target.value })}/></label>
    <div className="form-row"><label><Localized text={"Website"}/><input type="url" maxLength={250} placeholder={t("https://example.com")} value={profile.website} onChange={e => onChange({ ...profile, website: e.target.value })}/></label>
    <label><Localized text={"Languages spoken"}/><input maxLength={120} placeholder={market === "ro" ? t("Romanian, English") : t("English, Spanish")} value={profile.languages} onChange={e => onChange({ ...profile, languages: e.target.value })}/></label></div>
    </fieldset>
    <fieldset className="form-section"><legend><Localized text={"Contact details & preferences"}/></legend>
    <p className="small muted"><Localized text={"These details are private. Messaging stays in your HomeAtlas inbox; no email or SMS is sent."}/></p>
    <div className="form-row"><label><Localized text={"Phone"}/><input type="tel" maxLength={30} autoComplete="tel" value={profile.phone} onChange={e => onChange({ ...profile, phone: e.target.value })}/></label>
    <label><Localized text={"Location"}/><input maxLength={120} autoComplete="address-level2" placeholder={market === "ro" ? t("Bucure\u0219ti, Ilfov") : t("Austin, TX")} value={profile.location} onChange={e => onChange({ ...profile, location: e.target.value })}/></label></div>
    <label><Localized text={"Preferred contact method"}/><select value={profile.contactPreference} onChange={e => onChange({ ...profile, contactPreference: e.target.value === "phone" ? "phone" : e.target.value === "email" ? "email" : "in-app" })}><option value="in-app"><Localized text={"HomeAtlas messages"}/></option><option value="email"><Localized text={"Email (preference only)"}/></option><option value="phone"><Localized text={"Phone (preference only)"}/></option></select></label>
    </fieldset>
    <fieldset className="form-section"><legend><Localized text={"Your housing plans"}/></legend>
    <p className="small muted"><Localized text={"Optional, private preferences to keep your plans in one place. These do not change your search automatically."}/></p>
    <label><Localized text={"I am looking to"}/><select value={profile.lookingFor} onChange={e => {
            const value = e.target.value;
            onChange({ ...profile, lookingFor: value === "buy" || value === "rent" || value === "sell" || value === "let" ? value : "exploring" });
        }}><option value="exploring"><Localized text={"Explore options"}/></option><option value="buy"><Localized text={"Buy a home"}/></option><option value="rent"><Localized text={"Rent a home"}/></option><option value="sell"><Localized text={"Sell a property"}/></option><option value="let"><Localized text={"Rent out a property"}/></option></select></label>
    <label><Localized text={"Preferred areas"}/><input maxLength={250} placeholder={t("Cities, neighborhoods or ZIP codes")} value={profile.preferredAreas} onChange={e => onChange({ ...profile, preferredAreas: e.target.value })}/></label>
    <label><Localized text={"Budget currency"}/><select value={currency} onChange={event => onChange({ ...profile, budgetCurrency: event.target.value === "EUR" ? "EUR" : "USD" })}><option value="EUR"><Localized text={"EUR (\u20AC)"}/></option><option value="USD"><Localized text={"USD ($)"}/></option></select></label>
    <div className="form-row"><label>{currency === "EUR" ? t("Minimum budget (\u20AC)") : t("Minimum budget ($)")}<input type="number" min={0} max={1000000000} step="any" value={profile.budgetMin ?? ""} onChange={e => onChange({ ...profile, budgetMin: e.target.value === "" ? null : Number(e.target.value) })}/></label>
    <label>{currency === "EUR" ? t("Maximum budget (\u20AC)") : t("Maximum budget ($)")}<input type="number" min={0} max={1000000000} step="any" value={profile.budgetMax ?? ""} onChange={e => onChange({ ...profile, budgetMax: e.target.value === "" ? null : Number(e.target.value) })}/></label></div>
    <p className="small muted"><Localized text={"Use monthly rent for rental plans or total price for purchase plans."}/></p>
    <div className="form-row"><label><Localized text={"Preferred bedrooms"}/><input type="number" min={0} max={20} step={1} placeholder={t("0 for studio")} value={profile.preferredBeds ?? ""} onChange={e => onChange({ ...profile, preferredBeds: e.target.value === "" ? null : Number(e.target.value) })}/></label>
    <label><Localized text={"Target move date"}/><input type="date" value={profile.moveDate} onChange={e => onChange({ ...profile, moveDate: e.target.value })}/></label></div>
    </fieldset>
    {professional && <fieldset className="form-section"><legend><Localized text={"Professional details"}/></legend>
    <p className="small muted"><Localized text={"These optional details appear on your postings. Credentials are self-reported, not verified by HomeAtlas."}/></p>
    <label><Localized text={"Brokerage or company"}/><input maxLength={120} value={profile.company} onChange={e => onChange({ ...profile, company: e.target.value })}/></label>
    <div className="form-row"><label>{market === "ro" ? t("Professional registration (optional)") : t("License number")}<input maxLength={80} value={profile.licenseNumber} onChange={e => onChange({ ...profile, licenseNumber: e.target.value })}/></label>
    <label>{market === "ro" ? t("Registration region (optional)") : t("Licensing state / region")}<input maxLength={80} placeholder={market === "ro" ? t("Bucure\u0219ti / Ilfov") : t("Texas")} value={profile.licenseRegion} onChange={e => onChange({ ...profile, licenseRegion: e.target.value })}/></label></div>
    <label><Localized text={"Service areas"}/><input maxLength={250} placeholder={market === "ro" ? t("Bucure\u0219ti, Voluntari, Otopeni") : t("Austin, Round Rock, Cedar Park")} value={profile.serviceAreas} onChange={e => onChange({ ...profile, serviceAreas: e.target.value })}/></label>
    <label><Localized text={"Specialties"}/><input maxLength={250} placeholder={t("Residential sales, rentals, first-time buyers")} value={profile.specialties} onChange={e => onChange({ ...profile, specialties: e.target.value })}/></label>
    <label><Localized text={"Years of experience"}/><input type="number" min={0} max={80} value={profile.yearsExperience ?? ""} onChange={e => onChange({ ...profile, yearsExperience: e.target.value === "" ? null : Number(e.target.value) })}/></label>
    </fieldset>}
  </>;
}
