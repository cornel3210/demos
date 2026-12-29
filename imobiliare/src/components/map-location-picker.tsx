"use client";
import { useEffect, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import { marketSettings } from "@/lib/market";
import { useMarket } from "./market-provider";
export default function MapLocationPicker({ lat, lng, onChange }: {
    lat: number | null;
    lng: number | null;
    onChange: (lat: number, lng: number) => void;
}) {
    const { market, t } = useMarket();
    const config = marketSettings[market];
    const container = useRef<HTMLDivElement>(null);
    const map = useRef<maplibregl.Map | null>(null);
    const marker = useRef<maplibregl.Marker | null>(null);
    const initial = useRef({ lat, lng });
    const callback = useRef(onChange);
    const [error, setError] = useState("");
    useEffect(() => { callback.current = onChange; }, [onChange]);
    useEffect(() => {
        if (!container.current)
            return;
        const position = initial.current;
        let instance: maplibregl.Map;
        try {
            instance = new maplibregl.Map({
                container: container.current, style: "https://tiles.openfreemap.org/styles/positron",
                center: position.lat !== null && position.lng !== null ? [position.lng, position.lat] : [...config.center],
                zoom: position.lat === null ? 10 : 14, minZoom: 1, maxZoom: 18,
                attributionControl: { compact: false },
            });
        }
        catch (e) {
            queueMicrotask(() => setError(e instanceof Error ? e.message : "The map is unavailable. Enter coordinates below."));
            return;
        }
        map.current = instance;
        instance.addControl(new maplibregl.NavigationControl({ showCompass: false }));
        instance.on("click", e => callback.current(Math.max(-85, Math.min(85, e.lngLat.lat)), ((e.lngLat.lng + 180) % 360 + 360) % 360 - 180));
        instance.on("error", () => setError("Some map tiles could not load. You can still enter coordinates below."));
        instance.on("load", () => setError(""));
        return () => { marker.current?.remove(); marker.current = null; instance.remove(); map.current = null; };
    }, [config]);
    useEffect(() => {
        const instance = map.current;
        if (!instance)
            return;
        if (lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180) {
            marker.current?.remove();
            marker.current = null;
            return;
        }
        if (!marker.current) {
            marker.current = new maplibregl.Marker({ color: "#245c48", draggable: true }).setLngLat([lng, lat]).addTo(instance);
            marker.current.on("dragend", () => {
                const point = marker.current!.getLngLat();
                callback.current(Math.max(-85, Math.min(85, point.lat)), ((point.lng + 180) % 360 + 360) % 360 - 180);
            });
        }
        else
            marker.current.setLngLat([lng, lat]);
        if (!instance.getBounds().contains([lng, lat]))
            instance.easeTo({ center: [lng, lat] });
    }, [lat, lng]);
    return <div><div className="location-picker-map" ref={container} aria-label={t("Choose the property location on the map")}/>{error && <p className="form-error" role="status">{t(error)}</p>}</div>;
}
