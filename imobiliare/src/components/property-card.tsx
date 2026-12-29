"use client";
import Image from "next/image";
import Link from "next/link";
import { ArrowUpRight, Bath, BedDouble, Heart, LandPlot, MoveUpRight } from "lucide-react";
import type { Listing } from "@/lib/types";
import { isIllustrativePhoto, priceLabel } from "@/lib/listings";
import { useApp } from "./provider";
import { areaLabel, plotAreaLabel } from "@/lib/market";
import { accommodation } from "@/lib/property-presentation";
import { useMarket, Localized } from "./market-provider";
export function PropertyCard({ listing, selected, onSelect, priority = false }: {
    listing: Listing;
    selected?: boolean;
    onSelect?: (id: string) => void;
    priority?: boolean;
}) {
    const { language, t } = useMarket();
    const { favorites, toggleFavorite } = useApp();
    const saved = favorites.includes(listing.id);
    const rooms = accommodation(listing);
    const plot = plotAreaLabel(listing, language);
    const address = listing.address ?? t("Address not provided");
    return <article className={`property-card ${selected ? "card-selected" : ""}`} id={`card-${listing.id}`} onMouseEnter={() => onSelect?.(listing.id)} onFocus={() => onSelect?.(listing.id)}>
    <div className="card-image">
      <Link href={`/homes/${listing.id}`} aria-label={t("View {0}", { "0": listing.address })}>
        {listing.photos[0] ? <Image src={listing.photos[0]} alt={!isIllustrativePhoto(listing.photos[0]) ? t("Photo of {0}, supplied by the poster", { "0": address }) : t("Illustrative {0} photo, not the actual demo property", { "0": listing.type.toLowerCase() })} unoptimized={!!listing.owner} fill sizes="(max-width: 480px) 100vw, (max-width: 767px) 50vw, 30vw" priority={priority} loading={priority ? "eager" : "lazy"}/> : <span>{t("No photos available")}</span>}
      </Link>
      <span className={`listing-tag ${listing.tag.startsWith("Open") ? "tag-open" : ""}`}><span />{t(listing.tag)}</span>
      <button className={`favorite-button ${saved ? "is-saved" : ""}`} onClick={() => toggleFavorite(listing.id)} aria-label={saved ? t("Unsave {0}", { "0": listing.address }) : t("Save {0}", { "0": listing.address })} aria-pressed={saved}>
        <Heart size={19} fill={saved ? "currentColor" : "none"}/>
      </button>
      <span className="photo-caption">{!listing.photos.length ? t("No photos available") : isIllustrativePhoto(listing.photos[0]) ? t("Illustrative photo") : t("Poster-supplied photo")}</span>
      <span className="card-photo-count">{listing.photos.length ? 1 : 0} / {listing.photos.length}</span>
    </div>
    <div className="card-info">
      <div className="card-price-row"><Link href={`/homes/${listing.id}`} className="card-price">{priceLabel(listing, language)}</Link><span className="property-type">{t(listing.type)}</span></div>
      <div className="card-facts">{rooms && <span><BedDouble size={15}/>{rooms.count}<Localized text={rooms.suffix}/></span>}{"bathrooms" in listing.details && <span><Bath size={15}/>{listing.details.bathrooms ?? t("Not specified")}<Localized text={" baths"}/></span>}<span><MoveUpRight size={14}/>{areaLabel(listing, language)}</span>{listing.type === "Land" && <span>{t(listing.details.designation)}</span>}</div>
      {plot && <p className="card-plot-area"><LandPlot size={14}/><span>{t("Plot area")}: <strong>{plot}</strong></span></p>}
      {listing.market === "ro" && <p className="small muted">{t(`TVA ${listing.terms.vat.status}`)}{listing.terms.vat.rate !== null ? ` (${listing.terms.vat.rate}%)` : ""}</p>}
      <Link href={`/homes/${listing.id}`} className="card-address">{address}<ArrowUpRight size={15}/></Link>
      <p className="card-location">{listing.neighborhood} · {listing.city ?? t("Not specified")} {listing.zip ?? t("Postal code not provided")}</p>
      <div className="card-bottom"><span>{listing.broker}</span><span>{listing.isSample ? t("Demo listing") : t("Unverified posting")}</span></div>
    </div>
  </article>;
}
