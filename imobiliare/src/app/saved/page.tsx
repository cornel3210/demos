import { SavedExperience } from "@/components/saved-experience";
import { publicInventory } from "@/lib/property-store";
import { localizedMetadata } from "@/lib/market-language";
export const generateMetadata = () => localizedMetadata("Your collection");
export const dynamic = "force-dynamic";
export default async function SavedPage() { return <SavedExperience inventory={(await publicInventory())}/>; }
