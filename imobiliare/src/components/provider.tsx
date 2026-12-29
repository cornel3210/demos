"use client";
import { useMarket, Localized } from "@/components/market-provider";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Eye, EyeOff, House, LoaderCircle, X } from "lucide-react";
import type { Impersonator, SavedSearch, User } from "@/lib/types";
import { socialProviderLabels, type SocialProvider } from "@/lib/social-types";
export async function api<T>(url: string, method = "GET", data?: unknown, headers?: HeadersInit): Promise<T> {
    const response = await fetch(`/api/${url}`, {
        method, headers: { "Content-Type": "application/json", ...headers },
        body: data === undefined ? undefined : JSON.stringify(data),
    });
    const result = await response.json();
    if (!response.ok)
        throw new Error(result.error || "Request failed. Please try again.");
    return result as T;
}
export function navigateWithNewIdentity(destination: "/" | "/admin") {
    // Discard all per-account client state when the effective identity changes.
    window.location.assign(new URL(destination, window.location.origin).href);
}
type Account = {
    user: User | null;
    favorites: string[];
    searches: SavedSearch[];
    impersonator: Impersonator | null;
};
type AppContext = Account & {
    loading: boolean;
    openAuth: () => void;
    notify: (message: string, error?: boolean) => void;
    reload: () => Promise<Account>;
    toggleFavorite: (id: string) => Promise<void>;
    signOut: () => Promise<void>;
};
const Context = createContext<AppContext | null>(null);
export function useApp() {
    const context = useContext(Context);
    if (!context)
        throw new Error("AppProvider is missing.");
    return context;
}
export function Modal({ title, children, onClose, wide = false }: {
    title: string;
    children: ReactNode;
    onClose: () => void;
    wide?: boolean;
}) {
    const { t } = useMarket();
    const dialog = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const el = dialog.current;
        el?.showModal();
        const original = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        return () => { el?.close(); document.body.style.overflow = original; };
    }, []);
    return <dialog className={`modal ${wide ? "modal-wide" : ""}`} ref={dialog} aria-labelledby="modal-heading" onCancel={onClose} onClick={e => {
            if (e.target === e.currentTarget)
                onClose();
        }}>
    <div className="modal-body">
      <button className="icon-button modal-close" aria-label={t("Close dialog")} onClick={onClose}><X size={21}/></button>
      <h2 id="modal-heading">{title}</h2>
      {children}
    </div>
  </dialog>;
}
export function AppProvider({ children }: {
    children: ReactNode;
}) {
    const { t } = useMarket();
    const [account, setAccount] = useState<Account>({ user: null, favorites: [], searches: [], impersonator: null });
    const [returning, setReturning] = useState(false);
    const [loading, setLoading] = useState(true);
    const [auth, setAuth] = useState(false);
    const [signup, setSignup] = useState(false);
    const [visible, setVisible] = useState(false);
    const [busy, setBusy] = useState(false);
    const [authError, setAuthError] = useState("");
    const [authProvider, setAuthProvider] = useState<"local" | "entra" | null>(null);
    const [socialProviders, setSocialProviders] = useState<SocialProvider[]>([]);
    const [authRetry, setAuthRetry] = useState(0);
    const [toast, setToast] = useState<{
        message: string;
        error: boolean;
    } | null>(null);
    const pendingFavorite = useRef<string | null>(null);
    const saving = useRef(new Set<string>());
    const notify = useCallback((message: string, error = false) => setToast({ message, error }), []);
    const reload = useCallback(async () => {
        const data = await api<Account>("me");
        setAccount(data);
        return data;
    }, []);
    useEffect(() => {
        let active = true;
        api<Account>("me").then(data => {
            if (active)
                setAccount(data);
        })
            .catch(e => {
            if (active)
                notify(e.message, true);
        })
            .finally(() => {
            if (active)
                setLoading(false);
        });
        return () => { active = false; };
    }, [notify]);
    useEffect(() => {
        if (!auth)
            return;
        let active = true;
        Promise.all([api<{
                provider: "local" | "entra";
            }>("auth/config"),
            api<{
                providers: SocialProvider[];
            }>("auth/social/config")]).then(([data, social]) => {
            if (data.provider !== "local" && data.provider !== "entra")
                throw new Error("Invalid authentication configuration.");
            if (active) {
                setAuthProvider(data.provider);
                setSocialProviders(social.providers);
            }
        }).catch(error => {
            if (active)
                setAuthError(error instanceof Error ? error.message : "Sign-in is unavailable.");
        });
        return () => { active = false; };
    }, [auth, authRetry]);
    const openAuth = () => { setAuthError(""); setAuthProvider(null); setSocialProviders([]); setAuth(true); };
    const toggleFavorite = async (id: string) => {
        if (!account.user) {
            pendingFavorite.current = id;
            openAuth();
            return;
        }
        if (saving.current.has(id))
            return;
        saving.current.add(id);
        try {
            const saved = account.favorites.includes(id);
            await api(`favorites/${id}`, saved ? "DELETE" : "PUT");
            await reload();
            notify(saved ? "Home removed from your collection." : "A little closer to home. Saved to your collection.");
        }
        catch (e) {
            notify(e instanceof Error ? e.message : "Could not save this home.", true);
        }
        finally {
            saving.current.delete(id);
        }
    };
    const signOut = async () => {
        try {
            await api("logout", "POST");
            navigateWithNewIdentity("/");
        }
        catch (e) {
            notify(e instanceof Error ? e.message : "Could not sign out.", true);
        }
    };
    return <Context.Provider value={{
            ...account, loading, openAuth,
            notify, reload, toggleFavorite, signOut,
        }}>
    {account.impersonator && account.user && <aside className="impersonation-banner" aria-label={t("Active impersonation")}>
      <div><strong><Localized text={"Viewing as "}/>{account.user.name}</strong><span>{account.user.email} · {t(account.user.role)}<Localized text={" \u00B7 Admin: "}/>{account.impersonator.email}</span></div>
      <button className="button" disabled={returning} onClick={async () => {
                setReturning(true);
                try {
                    await api("admin/impersonation", "DELETE");
                    navigateWithNewIdentity("/admin");
                }
                catch (e) {
                    notify(e instanceof Error ? e.message : "Could not return to admin.", true);
                    setReturning(false);
                }
            }}>{returning ? t("Returning\u2026") : t("Return to admin")}</button>
    </aside>}
    {children}
    {toast && <div className={`toast ${toast.error ? "toast-error" : ""}`} role={toast.error ? "alert" : "status"}>
      {!toast.error && <Check size={19}/>}<span>{t(toast.message)}</span>
      <button aria-label={t("Dismiss notification")} onClick={() => setToast(null)}><X size={17}/></button>
    </div>}
    {auth && <Modal title={signup ? t("A new chapter starts here.") : t("Welcome home.")} onClose={() => { setAuth(false); pendingFavorite.current = null; }}>
      <div className="auth-icon"><House size={27}/></div>
      <p className="muted">{signup ? t("Create your account to keep your favorite places together.") : t("Sign in to find your saved homes and searches.")}</p>
      {authProvider === null ? <div className="form-stack">
        {authError ? <><p className="form-error" role="alert">{t(authError)}</p>
          <button className="button primary" onClick={() => { setAuthError(""); setAuthProvider(null); setAuthRetry(value => value + 1); }}><Localized text={"Retry"}/></button></> :
                    <p role="status"><LoaderCircle size={17} className="spin"/><Localized text={" Loading sign-in options..."}/></p>}
      </div> : authProvider === "entra" ? <div className="form-stack">
        <p>{signup ? t("Microsoft will verify your email with a code before HomeAtlas creates your account.") : t("Continue to Microsoft's secure sign-in page. New accounts must complete email verification.")}</p>
        {authError && <p className="form-error" role="alert">{t(authError)}</p>}
        <button className="button primary full" disabled={busy} onClick={async () => {
                    setBusy(true);
                    setAuthError("");
                    try {
                        const { url } = await api<{
                            url: string;
                        }>("auth/entra/start", "POST", {
                            intent: signup ? "signup" : "login",
                            returnTo: window.location.pathname + window.location.search,
                            favoriteId: pendingFavorite.current || undefined,
                        });
                        window.location.assign(url);
                    }
                    catch (error) {
                        setAuthError(error instanceof Error ? error.message : "Unable to start Entra sign-in.");
                        setBusy(false);
                    }
                }}>{busy && <LoaderCircle size={17} className="spin"/>}{signup ? t("Create verified account with Entra") : t("Continue with Entra External ID")}</button>
        <p className="small muted"><Localized text={"Passwords and verification codes stay with Microsoft. Local accounts are separate and cannot sign in in this mode. An email already used by another HomeAtlas account cannot be reused."}/></p>
      </div> : <form className="form-stack" onSubmit={async (e) => {
                    e.preventDefault();
                    const form = new FormData(e.currentTarget);
                    setBusy(true);
                    setAuthError("");
                    try {
                        await api("auth", "POST", { action: signup ? "signup" : "login", email: form.get("email"), password: form.get("password"), name: signup ? form.get("name") : undefined });
                        if (pendingFavorite.current) {
                            await api(`favorites/${pendingFavorite.current}`, "PUT");
                            pendingFavorite.current = null;
                        }
                        await reload();
                        setAuth(false);
                        notify(signup ? "Your next chapter is ready. Welcome to HomeAtlas." : "Welcome back.");
                    }
                    catch (e) {
                        setAuthError(e instanceof Error ? e.message : "Unable to sign in.");
                    }
                    finally {
                        setBusy(false);
                    }
                }}>
        {signup && <label><Localized text={"Your name"}/><input name="name" autoComplete="name" required minLength={2} maxLength={80} placeholder={t("Alex Morgan")}/></label>}
        <label><Localized text={"Email address"}/><input name="email" type="email" autoComplete="email" required maxLength={254} placeholder={t("you@example.com")}/></label>
        <label><Localized text={"Password"}/><div className="password-field"><input name="password" type={visible ? "text" : "password"} autoComplete={signup ? "new-password" : "current-password"} required minLength={12} maxLength={128} placeholder={t("At least 12 characters")}/>
          <button type="button" className="icon-button" aria-label={visible ? t("Hide password") : t("Show password")} onClick={() => setVisible(!visible)}>{visible ? <EyeOff size={18}/> : <Eye size={18}/>}</button></div></label>
        {authError && <p className="form-error" role="alert">{t(authError)}</p>}
        <button className="button primary full" disabled={busy}>{busy && <LoaderCircle size={17} className="spin"/>}{signup ? t("Create account") : t("Sign in")}</button>
      </form>}
      {authProvider && socialProviders.length > 0 && <div className="form-stack social-signin">
        <p className="small muted"><Localized text={"Or continue with a separate social account."}/></p>
        {socialProviders.map(provider => <button key={provider} className="button full" disabled={busy} onClick={async () => {
                        setBusy(true);
                        setAuthError("");
                        try {
                            const { url } = await api<{
                                url: string;
                            }>("auth/social/start", "POST", {
                                provider, intent: signup ? "signup" : "login",
                                returnTo: window.location.pathname + window.location.search,
                                favoriteId: pendingFavorite.current || undefined,
                            });
                            window.location.assign(url);
                        }
                        catch (error) {
                            setAuthError(error instanceof Error ? error.message : "Social sign-in is unavailable.");
                            setBusy(false);
                        }
                    }}><Localized text={"Continue with "}/>{socialProviderLabels[provider]}</button>)}
        <p className="small muted"><Localized text={"Social accounts require a verified email. We send a code if the provider cannot verify it. Existing accounts are not linked and their emails cannot be reused."}/></p>
      </div>}
      <p className="auth-switch">{signup ? t("Already found us?") : t("New around here?")} <button className="text-button" onClick={() => { setSignup(!signup); setAuthError(""); }}>{signup ? t("Sign in") : t("Create an account")}</button></p>
      {authProvider === "local" && <p className="small muted"><Localized text={"Local demo accounts only. No verification or password-recovery email is sent. Please use a test password, not one you use elsewhere."}/></p>}
    </Modal>}
  </Context.Provider>;
}
