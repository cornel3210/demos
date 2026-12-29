"use client";
import { numberLocale } from "@/lib/market";
import Link from "next/link";
import { useMarket, Localized } from "./market-provider";
import { useState } from "react";
import { ArrowRight, Bookmark, Heart, LoaderCircle, Search, Trash2 } from "lucide-react";
import type { Listing } from "@/lib/types";
import { api, Modal, useApp } from "./provider";
import { PropertyCard } from "./property-card";
import { socialProviderLabels, type SocialProvider } from "@/lib/social-types";
export function SavedExperience({ inventory }: {
    inventory: Listing[];
}) {
    const { t, language, market } = useMarket();
    const { user, impersonator, favorites, searches, loading, openAuth, reload, notify } = useApp();
    const [tab, setTab] = useState("homes");
    const [deleting, setDeleting] = useState(false);
    const [deleteOpen, setDeleteOpen] = useState(false);
    const [error, setError] = useState("");
    const [deleteProvider, setDeleteProvider] = useState<"local" | "entra" | SocialProvider | null>(null);
    const openDelete = async () => {
        setDeleteProvider(null);
        setError("");
        setDeleteOpen(true);
        try {
            const [{ provider }, social] = await Promise.all([
                api<{
                    provider: "local" | "entra";
                }>("auth/config"),
                api<{
                    provider: SocialProvider | null;
                }>("auth/social/session"),
            ]);
            if (provider !== "local" && provider !== "entra")
                throw new Error("Invalid authentication configuration.");
            setDeleteProvider(social.provider ?? provider);
        }
        catch (error) {
            setError(error instanceof Error ? error.message : "Account deletion is unavailable.");
        }
    };
    const saved = inventory.filter(l => favorites.includes(l.id) && l.status === "active");
    return <main className="collection-page">
    <div className="eyebrow"><Heart size={14}/><Localized text={"THE PLACES THAT STAY WITH YOU"}/></div>
    <h1><Localized text={"Your next chapter, "}/><span><Localized text={"collected."}/></span></h1>
    <p className="collection-subtitle"><Localized text={"A little inspiration today. A place to call home tomorrow."}/></p>
    {loading ? <div className="empty-state"><LoaderCircle className="spin"/><p><Localized text={"Opening your collection\u2026"}/></p></div> : !user ? <div className="collection-welcome"><div className="empty-icon"><Heart size={34}/></div><h2><Localized text={"Make room for your favorites."}/></h2><p><Localized text={"Sign in to save the homes you love and pick up your search on any device."}/></p><button className="button primary" onClick={openAuth}><Localized text={"Sign in to your collection"}/><ArrowRight size={17}/></button><Link href="/?mode=buy">    {market === "ro" ? t("Or explore Bucharest and Ilfov properties") : t("Or explore Austin homes")}</Link></div> : <>
      <div className="collection-tabs"><button className={tab === "homes" ? "selected" : ""} onClick={() => setTab("homes")}><Heart size={17}/><Localized text={"Saved homes "}/><span>{saved.length}</span></button><button className={tab === "searches" ? "selected" : ""} onClick={() => setTab("searches")}><Search size={17}/><Localized text={"Saved searches "}/><span>{searches.length}</span></button></div>
      {tab === "homes" ? saved.length ? <div className="collection-grid">{saved.map(l => <PropertyCard key={l.id} listing={l}/>)}</div> : <div className="empty-state"><Heart size={32}/><h2><Localized text={"A fresh start for your collection."}/></h2><p><Localized text={"Tap the heart on any home to keep it here."}/></p><Link className="button primary" href="/?mode=buy"><Localized text={"Find your favorites"}/><ArrowRight size={16}/></Link></div>
                : searches.length ? <div className="saved-search-list">{searches.map(s => <article key={s.id}><div className="search-folder"><Bookmark size={24}/></div><div><h2><Link href={`/?${s.query}`}>{s.name}</Link></h2><p><Localized text={"Saved "}/>{new Date(s.createdAt).toLocaleDateString(numberLocale(language))}<Localized text={" \u00B7 Email alerts not connected"}/></p></div><Link className="button" href={`/?${s.query}`}><Localized text={"View homes"}/><ArrowRight size={16}/></Link><button className="icon-button" aria-label={t("Delete {0}", { "0": s.name })} onClick={async () => {
                            try {
                                await api(`saved-searches/${s.id}`, "DELETE");
                                await reload();
                                notify("Saved search removed.");
                            }
                            catch (e) {
                                notify(e instanceof Error ? e.message : "Could not delete search.", true);
                            }
                        }}><Trash2 size={18}/></button></article>)}</div> : <div className="empty-state"><Search size={32}/><h2><Localized text={"Your search, ready when you are."}/></h2><p><Localized text={"Save your location and filters from the search page."}/></p><Link className="button primary" href="/?mode=buy"><Localized text={"Start exploring"}/><ArrowRight size={16}/></Link></div>}
      <div className="account-settings"><div><strong><Localized text={"Signed in as "}/>{user.name}</strong><p>{user.email}<Localized text={" \u00B7 Your collection is stored on this server."}/></p><Link className="text-button" href="/profile"><Localized text={"Edit your profile"}/></Link></div>{user.role === "user" && !impersonator && <button className="text-button" onClick={openDelete}><Localized text={"Delete account"}/></button>}</div>
    </>}
    {deleteOpen && <Modal title={t("Delete your account?")} onClose={() => setDeleteOpen(false)}>
      <p className="muted"><Localized text={"This permanently removes your account, photos, property postings, conversations, favorites, saved searches and inquiries submitted while signed in. Conversations about your properties are also removed from other participants' inboxes. Guest inquiries cannot be matched automatically. This cannot be undone."}/></p>
      {deleteProvider === null ? <div className="form-stack">{error ? <>
        <p className="form-error" role="alert">{t(error)}</p><button className="button" onClick={openDelete}><Localized text={"Retry"}/></button>
      </> : <p role="status"><Localized text={"Loading account confirmation..."}/></p>}</div> : <form className="form-stack" onSubmit={async (e) => {
                    e.preventDefault();
                    setDeleting(true);
                    setError("");
                    try {
                        if (deleteProvider === "entra") {
                            const { url } = await api<{
                                url: string;
                            }>("auth/entra/start", "POST", {
                                intent: "delete", confirmed: new FormData(e.currentTarget).get("confirmed") === "on",
                            });
                            window.location.assign(url);
                            return;
                        }
                        if (deleteProvider !== "local") {
                            const { url } = await api<{
                                url: string;
                            }>("auth/social/start", "POST", {
                                provider: deleteProvider, intent: "delete", confirmed: new FormData(e.currentTarget).get("confirmed") === "on",
                            });
                            window.location.assign(url);
                            return;
                        }
                        await api("account", "DELETE", { password: new FormData(e.currentTarget).get("password") });
                        await reload();
                        setDeleteOpen(false);
                        notify("Your account and connected records have been deleted.");
                    }
                    catch (e) {
                        setError(e instanceof Error ? e.message : "Could not delete your account.");
                    }
                    finally {
                        setDeleting(false);
                    }
                }}>
        {deleteProvider !== "local" ? <><p>{deleteProvider === "entra" ? t("You must authenticate again with Microsoft to confirm deletion. Your Microsoft identity itself is not deleted.") : t("Continue with {0} and enter a fresh code sent to your verified email to confirm deletion. Your provider account itself is not deleted.", { "0": socialProviderLabels[deleteProvider] })}</p>
          <label className="checkbox-label"><input name="confirmed" type="checkbox" required/><Localized text={"I confirm permanent deletion of my HomeAtlas account and data."}/></label></> :
                    <label><Localized text={"Confirm your password"}/><input name="password" type="password" autoComplete="current-password" required/></label>}
        {error && <p className="form-error" role="alert">{t(error)}</p>}
        <button className="button danger" disabled={deleting}>{deleting ? t("Please wait...") : deleteProvider === "local" ? t("Permanently delete account") :
                    deleteProvider === "entra" ? t("Confirm deletion with Microsoft") : t("Continue to deletion confirmation")}</button>
      </form>}
    </Modal>}
  </main>;
}
