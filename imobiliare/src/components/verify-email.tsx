"use client";
import { useMarket, Localized } from "@/components/market-provider";
import Link from "next/link";
import { useEffect, useState } from "react";
import { api } from "./provider";
type Pending = {
    provider: string;
    email: string | null;
    sent: boolean;
    deleting: boolean;
};
export function VerifyEmail() {
    const { t } = useMarket();
    const [pending, setPending] = useState<Pending | null>(null);
    const [email, setEmail] = useState("");
    const [sent, setSent] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    useEffect(() => {
        let active = true;
        api<Pending>("auth/social/pending").then(data => {
            if (active) {
                setPending(data);
                setEmail(data.email || "");
                setSent(data.sent);
            }
        }).catch(error => {
            if (active)
                setError(error instanceof Error ? error.message : "Verification is unavailable.");
        });
        return () => { active = false; };
    }, []);
    return <div className="empty-state">
    <h1>{pending?.deleting ? t("Confirm account deletion.") : t("Verify your email.")}</h1>
    {pending && <div className="form-stack">
      <p>{pending.deleting ? t("A fresh code to your verified email is required before permanently deleting your HomeAtlas account and connected data.") : t("Your provider did not prove a verified email. Enter the code we send before HomeAtlas creates a session or account.")}</p>
      <form className="form-stack" onSubmit={async (event) => {
                event.preventDefault();
                setBusy(true);
                setError("");
                setMessage("");
                try {
                    await api("auth/social/send-code", "POST", { email });
                    setSent(true);
                    setMessage("Code sent. It expires when this ten-minute sign-in request expires. Check your inbox and spam folder.");
                }
                catch (error) {
                    setError(error instanceof Error ? error.message : "Could not send the code.");
                }
                finally {
                    setBusy(false);
                }
            }}>
        <label><Localized text={"Email address"}/><input type="email" autoComplete="email" required maxLength={254} value={email} readOnly={!!pending.email || sent} onChange={event => setEmail(event.target.value)}/></label>
        <button className="button" disabled={busy}>{sent ? t("Resend code") : t("Send verification code")}</button>
      </form>
      {sent && <form className="form-stack" onSubmit={async (event) => {
                    event.preventDefault();
                    setBusy(true);
                    setError("");
                    try {
                        const data = await api<{
                            destination: string;
                        }>("auth/social/verify-code", "POST", { code: new FormData(event.currentTarget).get("code") });
                        window.location.assign(data.destination);
                    }
                    catch (error) {
                        setError(error instanceof Error ? error.message : "Could not verify the code.");
                        setBusy(false);
                    }
                }}>
        <label><Localized text={"Six-digit code"}/><input name="code" inputMode="numeric" pattern="[0-9]{6}" minLength={6} maxLength={6} autoComplete="one-time-code" required/></label>
        <button className={`button ${pending.deleting ? "danger" : "primary"}`} disabled={busy}>
          {pending.deleting ? t("Verify and permanently delete account") : t("Verify and continue")}</button>
      </form>}
      <p className="small muted"><Localized text={"Codes are single-use. Wait a minute between sends; at most three sends and five guesses per sign-in."}/></p>
    </div>}
    {!pending && !error && <p role="status"><Localized text={"Loading verification..."}/></p>}
    {message && <p role="status">{message}</p>}
    {error && <p className="form-error" role="alert">{t(error)}</p>}
    <Link className="button" href="/"><Localized text={"Cancel and return to HomeAtlas"}/></Link>
  </div>;
}
