"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { MessageCircle, Send } from "lucide-react";
import type { Listing, PublicProfile } from "@/lib/types";
import { api, useApp } from "./provider";
import { Avatar } from "./avatar";
import { useMarket, Localized } from "./market-provider";
export function OwnerContact({ listing, owner }: {
    listing: Listing;
    owner: PublicProfile;
}) {
    const { t, market } = useMarket();
    const { user, loading, openAuth } = useApp();
    const router = useRouter();
    const [message, setMessage] = useState(() => t("Hi, I’d like to learn more about {0}.", { 0: listing.address ?? t(listing.type) }));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const pending = useRef<{
        message: string;
        clientId: string;
    } | null>(null);
    return <div className="contact-card owner-contact" id="contact">
    <div className="owner-heading"><Avatar large name={owner.name} url={owner.avatarUrl}/><div><span className="eyebrow"><Localized text={"POSTED BY"}/></span><h2>{owner.name}</h2><p>{owner.headline || (owner.role === "broker" ? "Property broker" : "Property poster")}</p>{owner.company && <strong>{owner.company}</strong>}</div></div>
    {owner.bio && <p className="owner-bio">{owner.bio}</p>}
    <dl className="owner-facts">
      {[
            ["Languages", owner.languages], ["Service areas", owner.serviceAreas], ["Specialties", owner.specialties],
            ["Experience", owner.yearsExperience === null ? "" : t("{0} years", { 0: owner.yearsExperience })],
            [market === "ro" ? "Professional registration (unverified)" : "License (unverified)", [owner.licenseNumber, owner.licenseRegion].filter(Boolean).join(" · ")],
        ].filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>)}
    </dl>
    {owner.website && <a className="text-button" href={owner.website} target="_blank" rel="noreferrer"><Localized text={"Visit website"}/></a>}
    {user?.id === owner.id ? <div className="callout"><p><Localized text={"This is your property."}/></p><Link className="text-button" href={`/my-listings/${listing.id}/edit`}><Localized text={"Edit property"}/></Link><Link className="text-button" href="/messages"><Localized text={"Open your messages"}/></Link></div> : !user ? <div className="form-stack"><p><Localized text={"Ask the poster a question in a private conversation about this home."}/></p><button className="button primary full" onClick={openAuth} disabled={loading}><MessageCircle size={16}/><Localized text={"Sign in to message"}/></button></div> : <form className="form-stack" onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                setError("");
                const trimmed = message.trim();
                if (!pending.current || pending.current.message !== trimmed)
                    pending.current = { message: trimmed, clientId: crypto.randomUUID() };
                try {
                    const result = await api<{
                        id: string;
                    }>("conversations", "POST", { listingId: listing.id, ...pending.current });
                    router.push(`/messages/${result.id}`);
                }
                catch (e) {
                    setError(e instanceof Error ? e.message : "Unable to start a conversation.");
                }
                finally {
                    setBusy(false);
                }
            }}>
      <label><Localized text={"Message the poster"}/><textarea rows={4} required minLength={1} maxLength={2000} value={message} onChange={e => setMessage(e.target.value)}/></label>
      {error && <p className="form-error" role="alert">{t(error)}</p>}
      <button className="button primary full" disabled={busy}>{busy ? t("Sending...") : t("Send message")}<Send size={16}/></button>
    </form>}
    <p className="small muted owner-notice"><Localized text={"Messages stay in the participants' HomeAtlas inboxes. No email or SMS is sent. Posters and credentials are not verified; HomeAtlas does not collect deposits or payments."}/></p>
  </div>;
}
