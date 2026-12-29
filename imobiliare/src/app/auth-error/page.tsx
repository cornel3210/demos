import Link from "next/link";
import { Localized } from "@/components/market-provider";
const messages: Record<string, string> = {
    cancelled: "Sign-in was cancelled. No new HomeAtlas session was created.",
    expired: "Your sign-in request expired or was already used. Start again.",
    conflict: "This email belongs to another HomeAtlas account, or the email for your external account changed. Accounts are not linked; contact the site operator if needed.",
    email: "Entra did not return an acceptable verified email. The operator must configure the email-account verification flow and email token claim.",
    property: "You signed in, but your selected property could not be saved. Return to its page and try again.",
    delete: "Account deletion could not be confirmed or completed. Confirm the same regular-user account with fresh Microsoft authentication, or social sign-in and a fresh email code. If cleanup was interrupted, the account remains disabled until the operator resumes it.",
    invalid: "We could not validate this sign-in. Start again from HomeAtlas.",
    unavailable: "Sign-in is temporarily unavailable. Please try again later.",
};
export default async function AuthError({ searchParams }: {
    searchParams: Promise<{
        reason?: string;
    }>;
}) {
    const { reason } = await searchParams;
    return <main className="page-shell"><div className="empty-state">
    <h1>{reason === "property" ? <Localized text={"Your property could not be saved."}/> : reason === "delete" ? <Localized text={"Account deletion did not complete."}/> : <Localized text={"Sign-in could not be completed."}/>}</h1>
    <p role="alert"><Localized text={messages[reason || ""] || messages.invalid}/></p>
    <Link href="/" className="button primary"><Localized text={"Return to HomeAtlas"}/></Link>
  </div></main>;
}
