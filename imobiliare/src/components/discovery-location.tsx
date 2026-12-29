"use client";
import { useEffect, useRef, useState } from "react";
import { MapPin } from "lucide-react";
import { GEOJS_URL, geojsLocation, LOCATION_COOKIE, locationCookie, preferredLocation, selectedLocation } from "@/lib/discovery-location";
import type { RememberedLocation } from "@/lib/discovery-location";
import type { Market } from "@/lib/market";
import { useMarket } from "./market-provider";

export function useDiscoveryLocation({ initialLocation, profile, loading, market, enabled, explicit }: {
  initialLocation: RememberedLocation | null; profile: string; loading: boolean; market: Market; enabled: boolean; explicit: boolean;
}) {
  const [remembered, setRemembered] = useState(initialLocation);
  const [status, setStatus] = useState<"idle" | "detecting" | "unavailable">("idle");
  const [attempt, setAttempt] = useState(0);
  const [paused, setPaused] = useState(false);
  const interrupted = useRef(false);
  const location = preferredLocation(profile, remembered);
  useEffect(() => {
    if (loading || explicit || profile.trim() || remembered || !enabled || paused) return;
    let active = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    async function detect() {
      setStatus("detecting");
      try {
        const response = await fetch(GEOJS_URL, { signal: controller.signal, credentials: "omit", referrerPolicy: "no-referrer" });
        if (!response.ok) throw new Error("Location service unavailable.");
        const found = geojsLocation(await response.json(), market);
        if (!active || interrupted.current) return;
        document.cookie = locationCookie(found, window.location.protocol === "https:");
        setRemembered(found);
        setStatus("idle");
      } catch {
        if (active && !interrupted.current) setStatus("unavailable");
      } finally {
        clearTimeout(timeout);
      }
    }
    void detect();
    return () => { active = false; controller.abort(); clearTimeout(timeout); };
  }, [loading, explicit, profile, remembered, enabled, paused, attempt, market]);
  function pause() {
    interrupted.current = true;
    setPaused(true);
    setStatus("idle");
  }
  function remember(value: string) {
    pause();
    if (!value.trim()) {
      document.cookie = `${LOCATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${window.location.protocol === "https:" ? "; Secure" : ""}`;
      setRemembered(null);
      return;
    }
    const chosen = selectedLocation(value, market);
    document.cookie = locationCookie(chosen, window.location.protocol === "https:");
    setRemembered(chosen);
  }
  function retry() {
    interrupted.current = false;
    setPaused(false);
    setAttempt(value => value + 1);
  }
  return { location, status: explicit || location ? "idle" as const : status, pause, remember, retry };
}
export type DiscoveryLocationState = ReturnType<typeof useDiscoveryLocation>;

export function LocationNotice({ discovery, fallback, onChange }: {
  discovery: DiscoveryLocationState; fallback: boolean; onChange: () => void;
}) {
  const { t, city } = useMarket();
  const { location, status } = discovery;
  if (!location && status === "idle") return null;
  const message = location
    ? t(location.source === "profile" ? "Using your profile location: {0}" :
      location.source === "selected" ? "Remembered location: {0}" : "Approximate IP location: {0}", { 0: location.label })
    : t(status === "detecting" ? "Finding your approximate location..." : "Automatic location is unavailable. Choose a city.");
  return <div className="discovery-location" data-testid="discovery-location">
    <MapPin size={16} aria-hidden="true"/><div aria-live="polite" aria-atomic="true"><span>{message}</span>
      {fallback && location && <p>{t("No listings in {0} yet. Showing the {1} collection.", { 0: location.label, 1: city })}</p>}
    </div>
    {status === "unavailable" && <button className="text-button" onClick={discovery.retry}>{t("Retry location detection")}</button>}
    <button className="text-button" onClick={onChange}>{t("Change location")}</button>
  </div>;
}
