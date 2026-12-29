import { MessagesExperience } from "@/components/messages-experience";
import { localizedMetadata } from "@/lib/market-language";
export const generateMetadata = () => localizedMetadata("Property conversation");
export default async function ConversationPage({ params }: {
    params: Promise<{
        id: string;
    }>;
}) {
    const { id } = await params;
    return <MessagesExperience conversationId={id}/>;
}
