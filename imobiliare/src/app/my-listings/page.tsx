import { MyListings } from "@/components/my-listings";
import { localizedMetadata } from "@/lib/market-language";
export const generateMetadata = () => localizedMetadata("My properties");
export default function MyPropertiesPage() { return <MyListings />; }
