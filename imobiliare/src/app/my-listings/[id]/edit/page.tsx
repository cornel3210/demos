import { ListingEditor } from "@/components/listing-editor";
import { localizedMetadata } from "@/lib/market-language";
export const generateMetadata = () => localizedMetadata("Edit your property");
export default async function EditPropertyPage({ params }: {
    params: Promise<{
        id: string;
    }>;
}) {
    const { id } = await params;
    return <ListingEditor listingId={id}/>;
}
