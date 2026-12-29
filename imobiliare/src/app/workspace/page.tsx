import { Workspace } from "@/components/workspace";
import { localizedMetadata } from "@/lib/market-language";
export const generateMetadata = () => localizedMetadata("Broker workspace");
export default function WorkspacePage() { return <Workspace />; }
