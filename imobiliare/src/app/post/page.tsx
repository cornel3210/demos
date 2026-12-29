import { ListingEditor } from "@/components/listing-editor";
import { localizedMetadata } from "@/lib/market-language";
export const generateMetadata = () => localizedMetadata("Post a property");
export default function PostPropertyPage() { return <ListingEditor />; }
