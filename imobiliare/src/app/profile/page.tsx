import { ProfileExperience } from "@/components/profile-experience";
import { localizedMetadata } from "@/lib/market-language";
export const generateMetadata = () => localizedMetadata("Your profile");
export default function ProfilePage() { return <ProfileExperience />; }
