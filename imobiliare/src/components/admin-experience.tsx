"use client";
import { useMarket, Localized } from "@/components/market-provider";
import { useEffect, useState } from "react";
import { ArrowRight, LoaderCircle, LockKeyhole, Plus, Search, ShieldCheck, Sparkles } from "lucide-react";
import type { Profile, User } from "@/lib/types";
import { api, Modal, navigateWithNewIdentity, useApp } from "./provider";
import { ProfileFields } from "./profile-fields";
import { emptyProfile } from "@/lib/profile";
import { Avatar } from "./avatar";
import { PropertyImporter } from "./property-importer";
function CreateAccount({ onClose, onCreated }: {
    onClose: () => void;
    onCreated: () => void;
}) {
    const { market, t } = useMarket();
    const [profile, setProfile] = useState<Profile>({ ...emptyProfile, name: "" });
    const [email, setEmail] = useState("");
    const [role, setRole] = useState<"user" | "broker">("user");
    const [password, setPassword] = useState("");
    const [isFictional, setIsFictional] = useState(true);
    const [busy, setBusy] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [error, setError] = useState("");
    return <Modal title={t("Create an account.")} onClose={onClose}>
    <p className="muted"><Localized text={"Create a user or broker without verifying an inbox. Admin accounts are provisioned by the server operator."}/></p>
    <button className="text-button" onClick={() => {
            const names = market === "ro" ? ["Alex Popescu", "Andrei Ionescu", "Ioana Stan", "Maria Dumitrescu"] : ["Alex Morgan", "Jordan Rivera", "Taylor Brooks", "Casey Parker"];
            const index = Math.floor(Math.random() * names.length);
            setProfile({ ...emptyProfile, name: names[index], phone: market === "ro" ? "" : `(202) 555-01${String(Math.floor(Math.random() * 100)).padStart(2, "0")}`,
                location: market === "ro" ? "Bucure\u0219ti" : "Austin, TX",
                bio: market === "ro" ? "Profil fictiv pentru explorarea platformei Atlas Imobiliar." : "Fictional profile for exploring the HomeAtlas demo.",
                languages: market === "ro" ? "Rom\u00e2n\u0103" : "English",
                headline: market === "ro" ? "Un nou \u00eenceput \u00een Bucure\u0219ti" : "Exploring a new chapter in Austin" });
            setEmail(`demo-${crypto.randomUUID().slice(0, 12)}@example.test`);
            setIsFictional(true);
        }}><Sparkles size={16}/><Localized text={"Generate fake profile"}/></button>
    <form className="form-stack" onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError("");
            try {
                await api("admin/users", "POST", { ...profile, email, role, isFictional, password: password || undefined });
                onCreated();
            }
            catch (e) {
                setError(e instanceof Error ? e.message : "Could not create account.");
            }
            finally {
                setBusy(false);
            }
        }}>
      <label><Localized text={"Email address"}/><input type="email" required maxLength={254} value={email} onChange={e => setEmail(e.target.value)} placeholder={t("alex@example.test")} autoComplete="off"/></label>
      <label><Localized text={"Role"}/><select value={role} onChange={e => setRole(e.target.value === "broker" ? "broker" : "user")}><option value="user"><Localized text={"User"}/></option><option value="broker"><Localized text={"Broker"}/></option></select></label>
      <fieldset className="fields-group" disabled={busy || uploading}><ProfileFields profile={profile} onChange={setProfile} professional={role === "broker"} onBusyChange={setUploading}/></fieldset>
      <label className="admin-checkbox"><input type="checkbox" checked={isFictional} onChange={e => setIsFictional(e.target.checked)}/><Localized text={"Fictional test profile"}/></label>
      <label><Localized text={"Optional login password"}/><input type="password" autoComplete="new-password" minLength={12} maxLength={128} value={password} onChange={e => setPassword(e.target.value)}/></label>
      <p className="small muted"><Localized text={"Leave the password empty to access this account only through admin impersonation. No email or password is sent. Reserved example.test addresses do not need to exist."}/></p>
      {error && <p className="form-error" role="alert">{t(error)}</p>}
      <button className="button primary full" disabled={busy || uploading}>{busy ? t("Creating\u2026") : t("Create account")}</button>
    </form>
  </Modal>;
}
type Accounts = {
    users: User[];
    total: number;
    page: number;
};
function AdminAccounts() {
    const { t } = useMarket();
    const { notify } = useApp();
    const [data, setData] = useState<Accounts | null>(null);
    const [q, setQ] = useState("");
    const [page, setPage] = useState(0);
    const [version, setVersion] = useState(0);
    const [error, setError] = useState("");
    const [createOpen, setCreateOpen] = useState(false);
    const [switching, setSwitching] = useState<string | null>(null);
    useEffect(() => {
        let active = true;
        api<Accounts>(`admin/users?${new URLSearchParams({ q, page: String(page) })}`)
            .then(result => {
            if (active)
                setData(result);
        })
            .catch(e => {
            if (active)
                setError(e instanceof Error ? e.message : "Could not load accounts.");
        });
        return () => { active = false; };
    }, [q, page, version]);
    return <>
    <div className="admin-toolbar"><form className="admin-search" onSubmit={e => {
            e.preventDefault();
            setData(null);
            setError("");
            setQ(String(new FormData(e.currentTarget).get("q") || "").trim());
            setPage(0);
            setVersion(v => v + 1);
        }}><label className="sr-only" htmlFor="account-search"><Localized text={"Search accounts"}/></label><input id="account-search" name="q" maxLength={100} placeholder={t("Search name or email")}/><button className="button" aria-label={t("Search accounts")}><Search size={17}/></button></form>
      <button className="button primary" onClick={() => setCreateOpen(true)}><Plus size={16}/><Localized text={"Create account"}/></button></div>
    <p className="small muted"><Localized text={"Admins manage accounts and access the broker inbox. Brokers manage demo inquiries. Users explore and save homes. Impersonation uses the target account\u2019s permissions and is recorded with your admin identity."}/></p>
    {error && <p className="form-error" role="alert">{t(error)}</p>}
    {!data && !error && <div className="empty-state"><LoaderCircle className="spin"/><p><Localized text={"Loading accounts\u2026"}/></p></div>}
    {data && <><div className="workspace-heading"><h2>{data.total}<Localized text={" accounts"}/></h2><span className="small muted"><Localized text={"Page "}/>{page + 1}<Localized text={" of "}/>{Math.max(1, Math.ceil(data.total / 20))}</span></div>
      {data.users.length === 0 && <div className="empty-state"><h2><Localized text={"No accounts match your search."}/></h2></div>}
      <div className="admin-account-list">{data.users.map(account => <article className="admin-account-card" key={account.id}>
        <div className="admin-account-heading"><Avatar name={account.name} url={account.avatarUrl}/><div><h3>{account.name}</h3><p className="account-email">{account.email}</p></div><span className={`role-badge role-${account.role}`}>{t(account.role)}</span></div>
        {account.headline && <strong className="small">{account.headline}</strong>}
        {account.company && <p className="small">{account.company}</p>}
        {account.isFictional && <span className="small muted"><Localized text={"Fictional profile"}/></span>}
        {(account.phone || account.location) && <p className="small muted">{[account.phone, account.location].filter(Boolean).join(" · ")}</p>}
        {account.bio && <p className="account-bio">{account.bio}</p>}
        {account.role !== "admin" ? <button className="button" disabled={!!switching} aria-label={t("Impersonate {0}", { "0": account.name })} onClick={async () => {
                        setSwitching(account.id);
                        try {
                            await api("admin/impersonation", "POST", { userId: account.id });
                            navigateWithNewIdentity("/");
                        }
                        catch (e) {
                            notify(e instanceof Error ? e.message : "Could not start impersonation.", true);
                            setSwitching(null);
                        }
                    }}>{switching === account.id ? t("Switching\u2026") : t("View as this account")}<ArrowRight size={16}/></button>
                    : <p className="small muted"><Localized text={"Admin accounts cannot be impersonated."}/></p>}
      </article>)}</div>
      <div className="admin-pagination"><button className="button" disabled={page === 0} onClick={() => { setData(null); setError(""); setPage(page - 1); }}><Localized text={"Previous"}/></button><button className="button" disabled={(page + 1) * 20 >= data.total} onClick={() => { setData(null); setError(""); setPage(page + 1); }}><Localized text={"Next"}/></button></div>
    </>}
    {createOpen && <CreateAccount onClose={() => setCreateOpen(false)} onCreated={() => {
                setCreateOpen(false);
                setData(null);
                setError("");
                setPage(0);
                setVersion(v => v + 1);
                notify("Account created. You can now view as this account without its password.");
            }}/>}
  </>;
}
export function AdminExperience() {
    const { user, loading, openAuth } = useApp();
    return <main className="collection-page admin-page"><div className="eyebrow"><ShieldCheck size={15}/><Localized text={"ADMINISTRATION"}/></div><h1><Localized text={"People. Profiles. "}/><span><Localized text={"Possibilities."}/></span></h1><p className="collection-subtitle"><Localized text={"Create demo accounts and experience HomeAtlas from their perspective."}/></p>
    {loading ? <LoaderCircle className="spin"/> : user?.role === "admin" ? <><PropertyImporter key={`import-${user.id}`}/><AdminAccounts key={user.id}/></> : <div className="empty-state"><LockKeyhole size={32}/><h2><Localized text={"Admin access is required."}/></h2><p><Localized text={"Sign in as an administrator. The server operator provisions the initial admin using HOMEATLAS_ADMIN_EMAIL and HOMEATLAS_ADMIN_PASSWORD."}/></p>{!user && <button className="button primary" onClick={openAuth}><Localized text={"Sign in"}/><ArrowRight size={16}/></button>}</div>}
  </main>;
}
