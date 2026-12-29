"use client";
import { useMarket, Localized } from "@/components/market-provider";
import Link from "next/link";
import Image from "next/image";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, HousePlus, LoaderCircle, Pencil, Plus } from "lucide-react";
import type { Listing } from "@/lib/types";
import { priceLabel } from "@/lib/listings";
import { api, useApp } from "./provider";
export function OwnedProperties({ heading }: {
    heading?: string;
}) {
    const { t, language } = useMarket();
    const router = useRouter();
    const [listings, setListings] = useState<Listing[] | null>(null);
    const [error, setError] = useState("");
    const [busy, setBusy] = useState<string | null>(null);
    useEffect(() => {
        let active = true;
        api<{
            listings: Listing[];
        }>("my-listings").then(data => {
            if (active)
                setListings(data.listings);
        })
            .catch(e => {
            if (active)
                setError(e instanceof Error ? e.message : "Unable to load your properties.");
        });
        return () => { active = false; };
    }, []);
    return <>
    <div className="workspace-heading"><h2>{heading ?? `${listings?.length ?? 0} properties`}</h2><Link className="button primary" href="/post"><Plus size={16}/><Localized text={"Post a property"}/></Link></div>
    {error && <p className="form-error" role="alert">{t(error)}</p>}
    {!listings && !error && <p className="page-loading"><Localized text={"Loading your properties..."}/></p>}
    {listings?.length === 0 && <div className="empty-state"><HousePlus size={34}/><h2><Localized text={"Your first posting starts here."}/></h2><p><Localized text={"Create a sale or rental listing, add photos, and connect with interested people."}/></p></div>}
    <div className="owned-property-list">{listings?.map(listing => <article className="owned-property" key={listing.id}>
      {listing.photos[0] ? <Image src={listing.photos[0]} alt={listing.address ?? t("Address not provided")} width={220} height={160} unoptimized/> : <span>{t("No photos available")}</span>}
      <div><span className={`role-badge ${listing.status === "active" ? "" : "role-admin"}`}>{listing.status === "active" ? t("Published") : t("Withdrawn")}</span><h2>{listing.address ?? t("Address not provided")}</h2><p className="muted">{listing.city ?? t("Not specified")} {listing.zip ?? t("Postal code not provided")}</p><strong>{priceLabel(listing, language)} · {listing.mode === "buy" ? t("For sale") : t("For rent")}</strong>
        <div className="owned-actions">{listing.status === "active" && <Link className="text-button" href={`/homes/${listing.id}`}><Localized text={"View posting"}/><ArrowRight size={14}/></Link>}
          <Link className="text-button" href={`/my-listings/${listing.id}/edit`}><Pencil size={14}/><Localized text={"Edit property"}/></Link>
          <button className="text-button" disabled={busy !== null} onClick={async () => {
                setBusy(listing.id);
                setError("");
                try {
                    const { listing: updated } = await api<{
                        listing: Listing;
                    }>(`my-listings/${listing.id}`, "PATCH", { status: listing.status === "active" ? "withdrawn" : "active" });
                    setListings(current => current?.map(l => l.id === listing.id ? updated : l) ?? null);
                    router.refresh();
                }
                catch (e) {
                    setError(e instanceof Error ? e.message : "Unable to change this property's status.");
                }
                finally {
                    setBusy(null);
                }
            }}>{busy === listing.id ? t("Updating...") : listing.status === "active" ? t("Withdraw posting") : t("Republish property")}</button>
        </div>
      </div>
    </article>)}</div>
    <p className="small muted"><Localized text={"Withdrawing removes a property from discovery. Existing participants can still continue their private conversations in "}/><Link className="text-button" href="/messages"><Localized text={"Messages"}/></Link>.</p>
  </>;
}
export function MyListings() {
    const { user, loading, openAuth } = useApp();
    return <main className="collection-page"><div className="eyebrow"><HousePlus size={16}/><Localized text={"YOUR PROPERTIES"}/></div><h1><Localized text={"Your spaces. "}/><span><Localized text={"New possibilities."}/></span></h1><p className="collection-subtitle"><Localized text={"Manage the homes you have posted for sale or rent."}/></p>
    {loading ? <LoaderCircle className="spin"/> : user ? <OwnedProperties key={user.id}/> : <div className="empty-state"><h2><Localized text={"Sign in to manage your properties."}/></h2><button className="button primary" onClick={openAuth}><Localized text={"Sign in"}/><ArrowRight size={16}/></button></div>}
  </main>;
}
