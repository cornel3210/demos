"use client";
import Image from "next/image";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Bath, BedDouble, CalendarDays, CarFront, Check, ChevronLeft, ChevronRight, Flag, Heart, House, Images, LandPlot, Leaf, MapPin, MoveUpRight, Pencil, Phone, Send, Share2, ShieldCheck, Sparkles } from "lucide-react";
import type { Listing } from "@/lib/types";
import { isIllustrativePhoto, priceLabel } from "@/lib/listings";
import { api, Modal, useApp } from "./provider";
import { PropertyCard } from "./property-card";
import { OwnerContact } from "./owner-contact";
import { areaLabel, listingMarket, plotAreaLabel } from "@/lib/market";
import { accommodation, propertyFacts } from "@/lib/property-presentation";
import { isResidential, propertyOptionLabel } from "@/lib/property-model";
import { useMarket, Localized } from "./market-provider";
const PropertyMap = dynamic(() => import("./property-map"), { ssr: false, loading: () => <div className="map-loading"><Localized text={"Loading neighborhood map\u2026"}/></div> });
export function PropertyDetail({ listing: l, related }: {
    listing: Listing;
    related: Listing[];
}) {
    const { language, t, brand, market } = useMarket();
    const land = l.type === "Land" ? l.details : undefined;
    const metric = listingMarket(l) === "ro";
    const rooms = accommodation(l);
    const plot = plotAreaLabel(l, language);
    const facts: [string, string][] = [["Property type", t(l.type)], ...propertyFacts(l, language, t),
      ["Availability", l.terms.available || t("Contact manager")],
      ["Negotiable price", propertyOptionLabel(l.terms.negotiable, t)],
      ...(l.terms.commissionPercent === null ? [] : [["Agency commission (%)", String(l.terms.commissionPercent)]] as [string, string][]),
      ...(l.terms.hoaMonthly === null ? [] : [[metric ? "Association charges" : "HOA fee", priceLabel({ ...l, price: l.terms.hoaMonthly, mode: "rent" }, language)]] as [string, string][]),
      ...(l.mode === "rent" ? [...(isResidential(l.type) ? [["Pet policy", propertyOptionLabel(l.terms.petPolicy, t)]] : []),
        ...(l.terms.deposit === null ? [] : [["Security deposit", priceLabel({ ...l, price: l.terms.deposit, mode: "buy" }, language)]]),
        ...(l.terms.minimumLeaseMonths === null ? [] : [["Minimum lease (months)", String(l.terms.minimumLeaseMonths)]])] as [string, string][] : [])];
    const { user, favorites, toggleFavorite, notify, openAuth } = useApp();
    const [gallery, setGallery] = useState<number | null>(null);
    const [kind, setKind] = useState<"contact" | "tour">("tour");
    const [busy, setBusy] = useState(false);
    const [receipt, setReceipt] = useState<string | null>(null);
    const [error, setError] = useState("");
    const [report, setReport] = useState(false);
    const [reportBusy, setReportBusy] = useState(false);
    const [reportReceipt, setReportReceipt] = useState<string | null>(null);
    const [reportError, setReportError] = useState("");
    const key = useRef<string | null>(null);
    const lastPayload = useRef("");
    const mapListings = useMemo(() => [l], [l]);
    const isOwner = !!user && user.id === l.owner?.id;
    return <main className="detail-page">
    <div className="detail-breadcrumb"><Link href={`/?mode=${l.mode}&q=${encodeURIComponent(l.city ?? "")}`}><ArrowLeft size={16}/><Localized text={"Back to "}/>{l.city}<Localized text={" homes"}/></Link><div>
      {isOwner && <Link className="text-button" href={`/my-listings/${l.id}/edit`}><Pencil size={16}/><Localized text={"Edit posting"}/></Link>}
      <button className="text-button" onClick={async () => {
            try {
                await navigator.clipboard.writeText(window.location.href);
                notify("Link copied. Share a little possibility.");
            }
            catch {
                notify("Could not copy the link. Copy the address from your browser.", true);
            }
        }}><Share2 size={16}/><Localized text={"Share"}/></button>
      <button className="text-button" onClick={() => toggleFavorite(l.id)} aria-pressed={favorites.includes(l.id)}><Heart size={17} fill={favorites.includes(l.id) ? "currentColor" : "none"}/>{favorites.includes(l.id) ? t("Saved") : t("Save home")}</button>
    </div></div>
    <section className={`detail-gallery ${l.photos.length === 1 ? "gallery-single" : l.photos.length === 2 ? "gallery-pair" : ""}`} aria-label={l.isSample ? t("Sample property photos") : t("Property photos supplied by the poster")}>
      {l.photos.slice(0, 3).map((src, i) => <button key={src} className={`gallery-tile gallery-tile-${i}`} onClick={() => setGallery(i)} aria-label={t(isIllustrativePhoto(src) ? "Open illustrative photo {0}" : "Open photo {0}", { "0": i + 1 })}>
        <Image src={src} alt={!isIllustrativePhoto(src) ? t("Photo {0} of {1}, supplied by the poster", { "0": i + 1, "1": l.address }) : land ? t("Illustrative land image; not the actual demo property") : t("Illustrative {0} photo; not the actual demo property", { "0": t(i === 0 ? "home" : "interior") })} fill priority={i === 0} unoptimized={!!l.owner} sizes={i === 0 ? "(max-width: 700px) 100vw, 65vw" : "32vw"}/>
      </button>)}
      <span className="gallery-demo-tag">{l.isSample ? t("SAMPLE PROPERTY \u00B7 UNVERIFIED") : t("COMMUNITY POSTING \u00B7 UNVERIFIED")}</span>
      {!l.photos.length && <p>{t("No photos available")}</p>}
      <button className="button gallery-all" disabled={!l.photos.length} onClick={() => setGallery(0)}><Images size={17}/><Localized text={"View all "}/>{l.photos.length}<Localized text={" photos"}/></button>
    </section>
    <div className="detail-layout">
      <div className="detail-main">
        <div className="detail-status"><span className="status-dot"/>{l.mode === "buy" ? t("For sale") : t("For rent")}<span>·</span><span>{t(l.type)}</span><span className="detail-status-tag">{t(l.tag)}</span></div>
        <h1 className="detail-price">{priceLabel(l, language)}</h1>
        {metric && <p className="vat-disclosure">{t(`TVA ${l.terms.vat.status}`)}{l.terms.vat.rate === null ? "" : ` (${l.terms.vat.rate}%)`}</p>}
        {l.migration && <p className="callout">{t("Some details were generated while migrating this listing and have not been independently verified.")}</p>}
        {l.imported?.missingFields.length ? <p className="callout">{t("Some source details were not provided. Missing facts are shown as unknown, not invented.")}</p> : null}
        <h2 className="detail-address">{l.address ?? t("Address not provided")}</h2><p className="detail-neighborhood"><MapPin size={16}/>{l.neighborhood} · {l.city ?? t("Not specified")} {l.zip ?? t("Postal code not provided")}</p>
        <div className="detail-facts">{rooms && <div><BedDouble /><strong>{rooms.count}</strong><span>{t(rooms.label)}</span></div>}{"bathrooms" in l.details && <div><Bath /><strong>{l.details.bathrooms ?? t("Not specified")}</strong><span>{t("Bathrooms")}</span></div>}<div><MoveUpRight /><strong>{areaLabel(l, language)}</strong><span>{land ? t("Land area") : t("Interior area")}</span></div>{plot && <div className="detail-plot-area"><LandPlot /><strong>{plot}</strong><span>{t("Plot area")}</span></div>}{"parkingSpaces" in l.details && l.details.parkingSpaces !== null && <div><CarFront /><strong>{l.details.parkingSpaces}</strong><span>{t("Parking spaces")}</span></div>}</div>
        {land && <p className="callout"><Localized text={"Planning designation, road access and utilities are poster-supplied, not verified. Check the land registry, planning certificate and permitted use with the relevant authorities. Intravilan does not guarantee building permission."}/></p>}
        {l.mode === "rent" && <div className="rental-cost-box"><h3><Localized text={"A clearer look at costs"}/></h3><div><span><Localized text={"Base rent"}/></span><strong>{priceLabel(l, language)}</strong></div>        <p>{l.terms.fees || t("Additional fees and utilities are unknown. Contact the property manager for a full breakdown.")}</p><p className="small"><Localized text={"Base rent is not an all-in total. No rental applications or payments are accepted on this demo."}/></p></div>}
        <section className="detail-section"><div className="eyebrow"><Localized text={"ROOM FOR YOUR NEXT CHAPTER"}/></div><h2><Localized text={"A place to settle in. Space to be you."}/></h2><p>{l.description}</p><div className="highlights">{l.highlights.map((h, i) => <span key={h}>{i === 1 ? <Leaf size={17}/> : <Check size={17}/>}{h}</span>)}</div></section>
        <section className="detail-section"><h2><Localized text={"The little details."}/></h2><div className="facts-table">
          {facts.map(([label, value]) => <div key={label}><span>{t(label)}</span><strong>{value}</strong></div>)}
        </div></section>
        <section className="detail-section"><h2><Localized text={"Around the neighborhood."}/></h2><p className="muted">{[l.neighborhood, l.city].filter(Boolean).join(", ")} · {l.lat === null || l.lng === null ? t("Location not provided") : l.isSample ? t("Approximate sample location, not a verified property address.") : t("Location supplied by the poster; not independently verified.")}</p><div className="detail-map"><PropertyMap listings={mapListings} single/></div></section>
        <section className="detail-source"><ShieldCheck size={22}/><div><strong><Localized text={"Transparency comes with the territory."}/></strong><p>{l.isSample ? t(land ? "This is a seeded sample property. Its original address, price and facts were fictional, and its original land illustration is not a photograph of the property. Owner edits and uploaded photos are unverified. No real listing or brokerage relationship has been verified." : "This is a seeded sample property. Its original address, price and facts were fictional, and its original Unsplash photos are illustrative. Owner edits and uploaded photos are unverified. No real listing or brokerage relationship has been verified.") : t("Source: {0}. Property details, photos, availability and professional credentials are supplied by the poster and have not been independently verified. HomeAtlas does not process payments, deposits or rental applications.", { "0": l.broker })}</p><button className="text-button" onClick={() => {
            if (!user) {
                openAuth();
                return;
            }
            setReport(true);
        }}><Flag size={14}/><Localized text={"Report this listing"}/></button></div></section>
      </div>
      <aside className="contact-sidebar">
        {l.owner ? <OwnerContact listing={l} owner={l.owner}/> : <div className="contact-card" id="contact">
          <div className="contact-card-top"><div className="agent-avatar"><House size={23}/></div><div><strong><Localized text={"Your next step starts here."}/></strong><p>{market === "ro" ? t("{0} Demo", { "0": brand }) : l.mode === "buy" ? t("HomeAtlas Demo Realty") : t("HomeAtlas Demo Living")}</p></div></div>
          {receipt ? <div className="inquiry-receipt" role="status"><div className="receipt-icon"><Check size={29}/></div><h2><Localized text={"Request saved."}/></h2><p><Localized text={"Your demo request is stored locally. "}/><strong><Localized text={"No agent has been contacted, and no tour is booked."}/></strong></p><span className="receipt-ref"><Localized text={"Reference: "}/>{receipt.slice(0, 8).toUpperCase()}</span><button className="button full" onClick={() => { setReceipt(null); key.current = null; }}><Localized text={"Send another demo request"}/></button></div>
                : <>
              <div className="contact-tabs"><button className={kind === "tour" ? "selected" : ""} onClick={() => setKind("tour")}><CalendarDays size={16}/><Localized text={"Request a tour"}/></button><button className={kind === "contact" ? "selected" : ""} onClick={() => setKind("contact")}><Phone size={15}/><Localized text={"Contact"}/></button></div>
              <form className="form-stack" onSubmit={async (e) => {
                        e.preventDefault();
                        setBusy(true);
                        setError("");
                        const form = new FormData(e.currentTarget);
                        const payload = {
                            listingId: l.id, name: form.get("name"), email: form.get("email"), phone: form.get("phone"),
                            message: form.get("message"), kind, tourDate: kind === "tour" ? form.get("tourDate") : null,
                            acknowledged: form.get("acknowledged") === "on",
                        };
                        const serialized = JSON.stringify(payload);
                        if (!key.current || serialized !== lastPayload.current)
                            key.current = crypto.randomUUID();
                        lastPayload.current = serialized;
                        try {
                            const result = await api<{
                                id: string;
                            }>("inquiries", "POST", payload, { "idempotency-key": key.current });
                            setReceipt(result.id);
                        }
                        catch (e) {
                            setError(e instanceof Error ? e.message : "Could not store your request.");
                        }
                        finally {
                            setBusy(false);
                        }
                    }}>
                {kind === "tour" && <label><Localized text={"Preferred date"}/><input type="date" name="tourDate" required min={new Date().toISOString().slice(0, 10)}/></label>}
                <div className="form-row"><label><Localized text={"Your name"}/><input name="name" autoComplete="name" defaultValue={user?.name} placeholder={t("Full name")} required minLength={2} maxLength={80}/></label></div>
                <label><Localized text={"Email address"}/><input name="email" type="email" autoComplete="email" defaultValue={user?.email} required maxLength={254} placeholder={t("you@example.com")}/></label>
                <label><Localized text={"Phone "}/><span className="muted"><Localized text={"(optional)"}/></span><input name="phone" type="tel" autoComplete="tel" maxLength={30} placeholder={market === "ro" ? t("+40 7xx xxx xxx") : t("(512) 555-0100")}/></label>
                <label><Localized text={"Message"}/><textarea name="message" rows={3} minLength={5} maxLength={2000} required defaultValue={t("Hi, I’d like to learn more about {0}.", { 0: l.address })}/></label>
                <label className="checkbox-label contact-ack"><input type="checkbox" name="acknowledged" required/><span><Localized text={"I understand this demo stores my request locally and does not contact an agent."}/></span></label>
                {error && <p className="form-error" role="alert">{t(error)}</p>}
                <button className="button primary full" disabled={busy}>{busy ? t("Saving request\u2026") : kind === "tour" ? t("Request a demo tour") : t("Send demo inquiry")}<ArrowRight size={17}/></button>
                <p className="contact-privacy"><ShieldCheck size={13}/><Localized text={"No marketing opt-in. See our "}/><Link href="/privacy"><Localized text={"privacy notice"}/></Link>.</p>
              </form>
            </>}
        </div>}
        <div className="contact-reassurance"><Sparkles size={20}/><p><Localized text={"A small step toward"}/><br /><strong><Localized text={"something that feels like home."}/></strong></p></div>
      </aside>
    </div>
    <section className="related-section"><div className="eyebrow"><Localized text={"KEEP THE POSSIBILITIES OPEN"}/></div><h2><Localized text={"A few more places to picture yourself."}/></h2><div className="related-grid">{related.map(l => <PropertyCard listing={l} key={l.id}/>)}</div></section>
    {gallery !== null && <Modal wide title={t("A closer look \u00B7 {0} of {1}", { "0": gallery + 1, "1": l.photos.length })} onClose={() => setGallery(null)}>
      <div className="lightbox-image"><Image src={l.photos[gallery]} alt={!isIllustrativePhoto(l.photos[gallery]) ? t("Photo of {0}, supplied by the poster", { "0": l.address }) : t(land ? "Illustrative land image; not the actual demo property" : "Illustrative home photo, not the actual demo property")} fill sizes="90vw" unoptimized={!!l.owner}/>
        <button aria-label={t("Previous photo")} onClick={() => setGallery((gallery + l.photos.length - 1) % l.photos.length)}><ChevronLeft /></button>
        <button aria-label={t("Next photo")} onClick={() => setGallery((gallery + 1) % l.photos.length)}><ChevronRight /></button>
      </div><p className="small muted">{isIllustrativePhoto(l.photos[gallery]) ? t(land ? "Original land illustration. This image does not depict the fictional address." : "Illustrative Unsplash imagery. These photos do not depict the fictional address.") : t("Images supplied by the poster. HomeAtlas has not independently verified this property.")}</p>
    </Modal>}
    {report && <Modal title={t("Help keep the picture clear.")} onClose={() => { setReport(false); setReportReceipt(null); }}>
      {reportReceipt ? <div className="inquiry-receipt"><Check /><h3><Localized text={"Report stored."}/></h3><p><Localized text={"This demo report is saved for the local broker workspace, not sent to an external moderation team."}/></p><span className="receipt-ref">{reportReceipt.slice(0, 8).toUpperCase()}</span></div> : <form className="form-stack" onSubmit={async (e) => {
                    e.preventDefault();
                    setReportBusy(true);
                    setReportError("");
                    const form = new FormData(e.currentTarget);
                    try {
                        const r = await api<{
                            id: string;
                        }>("reports", "POST", { listingId: l.id, reason: form.get("reason"), details: form.get("details") });
                        setReportReceipt(r.id);
                    }
                    catch (e) {
                        setReportError(e instanceof Error ? e.message : "Could not store report.");
                    }
                    finally {
                        setReportBusy(false);
                    }
                }}>
        <p className="muted"><Localized text={"What should we take a closer look at?"}/></p>
        <label><Localized text={"Reason"}/><select name="reason">{["Inaccurate information", "Suspicious listing", "Discriminatory content", "Other"].map(reason => <option key={reason} value={reason}>{t(reason)}</option>)}</select></label>
        <label><Localized text={"Details"}/><textarea name="details" rows={4} minLength={5} maxLength={1500} required placeholder={t("Tell us what you noticed.")}/></label>
        {reportError && <p className="form-error" role="alert">{t(reportError)}</p>}
        <button className="button primary" disabled={reportBusy}><Send size={16}/>{reportBusy ? t("Saving\u2026") : t("Submit demo report")}</button>
      </form>}
    </Modal>}
    <div className="detail-mobile-cta"><strong>{priceLabel(l, language)}</strong>{isOwner ? <Link href={`/my-listings/${l.id}/edit`} className="button primary"><Pencil size={17}/><Localized text={"Edit posting"}/></Link> : <a href="#contact" className="button primary"><CalendarDays size={17}/><Localized text={"Get in touch"}/></a>}</div>
  </main>;
}
