import { Localized } from "@/components/market-provider";
import { Suspense } from "react";
import { HomeExperience } from "@/components/home-experience";
import { currentUser } from "@/lib/auth";
import { publicInventory } from "@/lib/property-store";
import { cookies } from "next/headers";
import { marketConfig } from "@/lib/market-config";
import { geolocationEnabled, LOCATION_COOKIE, readLocationCookie } from "@/lib/discovery-location";
export const dynamic = "force-dynamic";
export default async function Home() {
    const user = await currentUser();
    const market = marketConfig().market;
    const remembered = readLocationCookie((await cookies()).get(LOCATION_COOKIE)?.value, market);
    return <Suspense fallback={<main className="page-loading"><Localized text={"Opening HomeAtlas..."}/></main>}><HomeExperience inventory={(await publicInventory())} signedIn={!!user} savedLocation={user?.location || ""} initialLocation={remembered} geolocation={geolocationEnabled()}/></Suspense>;
}
