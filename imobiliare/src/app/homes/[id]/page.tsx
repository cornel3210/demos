import type { Metadata } from "next";
import { serverText } from "@/lib/market-language";
import { notFound } from "next/navigation";
import { publicInventory, publicListing } from "@/lib/property-store";
import { PropertyDetail } from "@/components/property-detail";
export const dynamic = "force-dynamic";
export async function generateMetadata({ params }: {
    params: Promise<{
        id: string;
    }>;
}): Promise<Metadata> {
    const { id } = await params;
    const listing = (await publicListing(id));
    return { title: listing ? `${listing.address ?? await serverText("Address not provided")}${listing.owner ? "" : ` — ${await serverText("Demo property")}`}` : await serverText("Property not found") };
}
export default async function ListingPage({ params }: {
    params: Promise<{
        id: string;
    }>;
}) {
    const { id } = await params;
    const listing = (await publicListing(id));
    if (!listing)
        notFound();
    return <PropertyDetail listing={listing} related={(await publicInventory()).filter(l => l.mode === listing.mode && l.id !== id).slice(0, 3)}/>;
}
