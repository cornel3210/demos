"use client";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Image from "next/image";
import Link from "next/link";
import maplibregl from "maplibre-gl";
import { Expand, Layers, MapPin, Search } from "lucide-react";
import type { Listing } from "@/lib/types";
import { isIllustrativePhoto, priceLabel } from "@/lib/listings";
import { areaLabel, listingMarket, marketSettings, numberLocale } from "@/lib/market";
import { accommodation } from "@/lib/property-presentation";
import { useMarket, Localized } from "./market-provider";
export default function PropertyMap({ listings, selected, onSelect, onBounds, single = false }: {
    listings: Listing[];
    selected?: string | null;
    onSelect?: (id: string) => void;
    onBounds?: (bounds: [
        number,
        number,
        number,
        number
    ]) => void;
    single?: boolean;
}) {
    const { market, language, t } = useMarket();
    const config = marketSettings[market];
    const container = useRef<HTMLDivElement>(null);
    const map = useRef<maplibregl.Map | null>(null);
    const markers = useRef<{
        id: string;
        marker: maplibregl.Marker;
        el: HTMLButtonElement;
    }[]>([]);
    const [moved, setMoved] = useState(false);
    const [error, setError] = useState("");
    const [preview, setPreview] = useState<{
        listing: Listing;
        container: HTMLDivElement;
    } | null>(null);
    const previewId = useId();
    const onSelectRef = useRef(onSelect);
    useEffect(() => { onSelectRef.current = onSelect; }, [onSelect]);
    useEffect(() => {
        if (!container.current)
            return;
        let instance: maplibregl.Map;
        try {
            instance = new maplibregl.Map({
                container: container.current,
                style: "https://tiles.openfreemap.org/styles/positron",
                center: [...config.center], zoom: single ? 14 : config.zoom,
                attributionControl: { compact: false },
                maxZoom: 17, minZoom: 1,
            });
        }
        catch (e) {
            queueMicrotask(() => setError(e instanceof Error ? e.message : "Your browser could not initialize the map."));
            return;
        }
        map.current = instance;
        instance.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
        instance.on("moveend", e => {
            if (e.originalEvent)
                setMoved(true);
        });
        instance.on("error", () => setError("Some map content could not load. The home list is still available."));
        instance.on("load", () => setError(""));
        return () => { instance.remove(); map.current = null; };
    }, [single, config]);
    useEffect(() => {
        const instance = map.current;
        if (!instance)
            return;
        const popup = new maplibregl.Popup({
            closeButton: false, closeOnClick: false, focusAfterOpen: false,
            offset: 38, maxWidth: "240px", className: "map-property-popup",
        });
        const content = document.createElement("div");
        let activeMarker: HTMLButtonElement | null = null;
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        const cancelClose = () => { clearTimeout(closeTimer); };
        const closePreview = () => {
            cancelClose();
            activeMarker?.removeAttribute("aria-describedby");
            activeMarker = null;
            popup.remove();
        };
        const scheduleClose = () => {
            cancelClose();
            closeTimer = setTimeout(() => {
                if (document.activeElement !== activeMarker && !content.contains(document.activeElement))
                    closePreview();
            }, 150);
        };
        const escapePreview = (event: KeyboardEvent) => {
            if (event.key === "Escape")
                closePreview();
        };
        content.addEventListener("mouseenter", cancelClose);
        content.addEventListener("mouseleave", scheduleClose);
        content.addEventListener("focusin", cancelClose);
        content.addEventListener("focusout", scheduleClose);
        content.addEventListener("keydown", escapePreview);
        popup.on("close", () => setPreview(null));
        markers.current.forEach(m => m.marker.remove());
        const located = listings.filter((l): l is Listing & { lng: number; lat: number } =>
            typeof l.lng === "number" && typeof l.lat === "number");
        markers.current = located.map(l => {
            const el = document.createElement("button");
            el.type = "button";
            el.className = "map-price";
            el.textContent = l.price === null ? t("Price not provided") : listingMarket(l) === "ro" ? `${(l.mode === "buy" ? Math.round(l.price / 1000) : l.price).toLocaleString(numberLocale(language))}${l.mode === "buy" ? "k" : ""} €`
                : l.mode === "buy" ? `$${Math.round(l.price / 1000)}k` : `$${l.price.toLocaleString(numberLocale(language))}`;
            el.setAttribute("aria-label", `${l.address ?? t("Address not provided")}, ${priceLabel(l, language)}`);
            el.addEventListener("click", () => onSelectRef.current?.(l.id));
            const showPreview = () => {
                cancelClose();
                activeMarker?.removeAttribute("aria-describedby");
                activeMarker = el;
                el.setAttribute("aria-describedby", previewId);
                popup.setLngLat([l.lng, l.lat]).setDOMContent(content).addTo(instance);
                setPreview({ listing: l, container: content });
            };
            el.addEventListener("mouseenter", showPreview);
            el.addEventListener("mouseleave", scheduleClose);
            el.addEventListener("focus", showPreview);
            el.addEventListener("blur", scheduleClose);
            el.addEventListener("keydown", escapePreview);
            const marker = new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat([l.lng, l.lat]).addTo(instance);
            return { id: l.id, marker, el };
        });
        if (single && located[0])
            instance.jumpTo({ center: [located[0].lng, located[0].lat], zoom: 14 });
        else if (located.some(l => l.owner && !l.isSample)) {
            const bounds = new maplibregl.LngLatBounds();
            located.forEach(l => bounds.extend([l.lng, l.lat]));
            instance.fitBounds(bounds, { padding: 55, maxZoom: 14, duration: 0 });
        }
        return () => { closePreview(); markers.current.forEach(m => m.marker.remove()); markers.current = []; };
    }, [listings, single, previewId, language, t]);
    useEffect(() => {
        markers.current.forEach(m => {
            m.el.classList.toggle("map-price-selected", m.id === selected);
            m.el.setAttribute("aria-pressed", String(m.id === selected));
        });
    }, [selected, listings]);
    return <div className={`map-shell ${single ? "single-map" : ""}`}>
    <div ref={container} className="map-canvas" aria-label={t("Map of property locations")}/>
    {preview && createPortal(<article className="map-property-preview" id={previewId} aria-label={t("Preview of {0}", { "0": preview.listing.address })}>
      <Link href={`/homes/${preview.listing.id}`} aria-label={t("View {0} from map", { "0": preview.listing.address })}>
        {preview.listing.photos[0] ? <Image src={preview.listing.photos[0]} width={220} height={105} unoptimized={!!preview.listing.owner} alt={isIllustrativePhoto(preview.listing.photos[0]) ? t("Illustrative photo, not the actual demo property") : t("Poster-supplied photo of {0}", { "0": preview.listing.address })}/> : <span>{t("No photos available")}</span>}
        <div className="map-preview-details">
          <strong>{priceLabel(preview.listing, language)}</strong>
          <p className="map-preview-facts">{preview.listing.type === "Land" ? t("Land") : <>
            {accommodation(preview.listing) && <>{accommodation(preview.listing)!.count}{t(preview.listing.market === "ro" ? " rooms" : " beds")} · </>}
            {"bathrooms" in preview.listing.details && <>{preview.listing.details.bathrooms}{t(" baths")}</>}
          </>} · {areaLabel(preview.listing, language)}</p>
          <p className="map-preview-address">{preview.listing.address ?? t("Address not provided")}</p>
          <p className="map-preview-caption">{preview.listing.city ?? t("Not specified")} · {!preview.listing.photos.length ? t("No photos available") : isIllustrativePhoto(preview.listing.photos[0]) ? t("Illustrative photo") : t("Unverified posting")}</p>
        </div>
      </Link>
    </article>, preview.container)}
    {!single && <div className="map-top-label"><MapPin size={14}/><Localized text={"Explore the area"}/><span className="map-label-dot"/></div>}
    {moved && onBounds && <button className="button map-search" onClick={() => {
                const b = map.current?.getBounds();
                if (b) {
                    onBounds([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]);
                    setMoved(false);
                }
            }}><Search size={16}/><Localized text={"Search this area"}/></button>}
    {error && <div className="map-error" role="status">{t(error)}</div>}
    {!single && <div className="map-bottom-actions">
      <span><Layers size={15}/><Localized text={"Street map"}/></span>
      <button aria-label={market === "ro" ? t("Reset map to Bucharest") : t("Reset map to Austin")} title={market === "ro" ? t("Reset map to Bucharest") : t("Reset map to Austin")} onClick={() => map.current?.flyTo({ center: [...config.center], zoom: config.zoom })}><Expand size={18}/></button>
    </div>}
  </div>;
}
