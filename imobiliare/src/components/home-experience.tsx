"use client";
import { useMarket, Localized } from "@/components/market-provider";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowRight, House, LoaderCircle } from "lucide-react";
import type { Listing } from "@/lib/types";
import { ConversationInbox } from "./messages-experience";
import { OwnedProperties } from "./my-listings";
import { SearchExperience } from "./search-experience";
import { useApp } from "./provider";
import { LocationNotice, useDiscoveryLocation } from "./discovery-location";
import { localDiscoveryFilters } from "@/lib/discovery-location";
import type { RememberedLocation } from "@/lib/discovery-location";
import { filtersForMarket, searchListings, serializeFilters } from "@/lib/search";
import { PropertyCard } from "./property-card";
export function HomeExperience({ inventory, signedIn, savedLocation, initialLocation, geolocation }: {
    inventory: Listing[];
    signedIn: boolean;
    savedLocation: string;
    initialLocation: RememberedLocation | null;
    geolocation: boolean;
}) {
    const { t, market, city } = useMarket();
    const { user, loading } = useApp();
    const params = useSearchParams();
    const router = useRouter();
    const explicit = params.has("q") || params.has("bounds");
    const discovery = useDiscoveryLocation({ initialLocation, profile: loading ? savedLocation : user?.location || "",
        loading, market, enabled: geolocation, explicit });
    if (loading)
        return signedIn ? <main className="page-loading" aria-busy="true"><LoaderCircle className="spin"/><Localized text={"Opening your home..."}/></main> : <SearchExperience inventory={inventory} discovery={discovery}/>;
    if (!user || params.size > 0)
        return <SearchExperience inventory={inventory} discovery={discovery}/>;
    const local = localDiscoveryFilters(inventory, filtersForMarket(market), market, discovery.location);
    const recommendations = searchListings(inventory, local.filters).slice(0, 6);
    return <main className="collection-page dashboard-page">
    <div className="eyebrow"><House size={15}/><Localized text={"YOUR HOME BASE"}/></div>
    <h1><Localized text={"Welcome back, "}/><span>{user.name}.</span></h1>
    <p className="collection-subtitle"><Localized text={"Catch up on messages, reply to interested people, and manage your postings. Conversations with the latest activity appear first; unread messages are marked."}/></p>
    <div className="dashboard-layout" key={user.id}>
      <section className="dashboard-messages" aria-label={t("Messages")}>
        <ConversationInbox title={t("Messages")}/>
        <Link className="text-button dashboard-inbox-link" href="/messages"><Localized text={"Open full inbox"}/><ArrowRight size={15}/></Link>
      </section>
      <section className="dashboard-postings" aria-label={t("My postings")}>
        <OwnedProperties heading={t("My postings")}/>
      </section>
    </div>
    <section className="dashboard-recommendations" aria-label={t("Local property recommendations")}>
      <h2>{t("Properties to explore in {0}", { 0: local.filters.q || city })}</h2>
      <LocationNotice discovery={discovery} fallback={local.fallback} onChange={() => router.push("/?mode=buy")}/>
      <div className="property-grid">{recommendations.map(listing => <PropertyCard key={listing.id} listing={listing}/>)}</div>
      <Link className="text-button" href={`/?${serializeFilters(local.filters)}`}>{t("Explore local properties")}<ArrowRight size={15}/></Link>
    </section>
  </main>;
}
