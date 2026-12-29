import { Localized } from "@/components/market-provider";
import { marketConfig } from "@/lib/market-config";
import Link from "next/link";
import { Compass } from "lucide-react";
export default function NotFound() {
    return <main className="empty-state not-found"><Compass size={42}/><div className="eyebrow"><Localized text={"A SMALL DETOUR"}/></div><h1><Localized text={"This place is off the map."}/></h1><p><Localized text={"The page may have moved, or this demo listing is unavailable."}/></p><Link className="button primary" href="/?mode=buy">    <Localized text={marketConfig().market === "ro" ? "Back to Bucharest and Ilfov properties" : "Back to Austin homes"}/></Link></main>;
}
