import { MessagesExperience } from "@/components/messages-experience";
import { localizedMetadata } from "@/lib/market-language";
export const generateMetadata = () => localizedMetadata("Your messages");
export default function MessagesPage() { return <MessagesExperience />; }
