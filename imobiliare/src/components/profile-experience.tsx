"use client";
import { useMarket, Localized } from "@/components/market-provider";
import { useState } from "react";
import { ArrowRight, LoaderCircle, UserRound } from "lucide-react";
import type { Profile, User } from "@/lib/types";
import { api, useApp } from "./provider";
import { ProfileFields } from "./profile-fields";
import { profileSchema } from "@/lib/profile";
function ProfileForm({ user }: {
    user: User;
}) {
    const { t } = useMarket();
    const { reload, notify } = useApp();
    const [profile, setProfile] = useState<Profile>(() => profileSchema.parse(user));
    const [busy, setBusy] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [error, setError] = useState("");
    return <form className="form-stack profile-form" onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError("");
            try {
                await api("profile", "PATCH", profile);
                await reload();
                notify("Profile updated.");
            }
            catch (e) {
                setError(e instanceof Error ? e.message : "Unable to update profile.");
            }
            finally {
                setBusy(false);
            }
        }}>
    <div className="profile-summary"><strong>{user.email}</strong><span className={`role-badge role-${user.role}`}>{t(user.role)}</span>{user.isFictional && <span className="small muted"><Localized text={"Fictional profile"}/></span>}</div>
    <p className="small muted"><Localized text={"Email and role are managed separately from profile details. Use test information in this demo."}/></p>
    <fieldset className="fields-group" disabled={busy || uploading}><ProfileFields profile={profile} onChange={setProfile} professional={user.role !== "user"} onBusyChange={setUploading}/></fieldset>
    {error && <p className="form-error" role="alert">{t(error)}</p>}
    <button className="button primary" disabled={busy || uploading}>{busy ? t("Saving\u2026") : t("Save profile")}</button>
  </form>;
}
export function ProfileExperience() {
    const { user, loading, openAuth } = useApp();
    return <main className="collection-page"><div className="eyebrow"><UserRound size={15}/><Localized text={"YOUR PROFILE"}/></div><h1><Localized text={"A little more "}/><span><Localized text={"about you."}/></span></h1>
    {loading ? <LoaderCircle className="spin"/> : user ? <ProfileForm key={user.id} user={user}/> : <div className="empty-state"><h2><Localized text={"Sign in to your profile."}/></h2><button className="button primary" onClick={openAuth}><Localized text={"Sign in"}/><ArrowRight size={16}/></button></div>}
  </main>;
}
