import { AdminExperience } from "@/components/admin-experience";
import { localizedMetadata } from "@/lib/market-language";
export const generateMetadata = () => localizedMetadata("Account administration");
export default function AdminPage() { return <AdminExperience />; }
