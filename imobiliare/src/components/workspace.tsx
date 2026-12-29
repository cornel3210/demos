"use client";
import { useMarket, Localized } from "@/components/market-provider";
import { numberLocale } from "@/lib/market";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, Inbox, LoaderCircle, LockKeyhole, RefreshCw } from "lucide-react";
import { findListing } from "@/lib/listings";
import type { Lead } from "@/lib/types";
import { api, useApp } from "./provider";
type Report = {
    id: string;
    listingId: string;
    reason: string;
    details: string;
    createdAt: string;
};
export function Workspace() {
    const { t, language } = useMarket();
    const { user, loading, openAuth, notify } = useApp();
    const [data, setData] = useState<{
        leads: Lead[];
        reports: Report[];
    } | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const load = useCallback(async () => {
        setBusy(true);
        setError("");
        try {
            setData(await api("workspace"));
        }
        catch (e) {
            setError(e instanceof Error ? e.message : "Unable to load workspace.");
        }
        finally {
            setBusy(false);
        }
    }, []);
    useEffect(() => {
        if (user?.role !== "broker" && user?.role !== "admin")
            return;
        let active = true;
        api<{
            leads: Lead[];
            reports: Report[];
        }>("workspace")
            .then(result => {
            if (active)
                setData(result);
        })
            .catch(e => {
            if (active)
                setError(e instanceof Error ? e.message : "Unable to load workspace.");
        });
        return () => { active = false; };
    }, [user?.id, user?.role]);
    return <main className="workspace-page"><div className="eyebrow"><Inbox size={15}/><Localized text={"BROKER WORKSPACE"}/></div><h1><Localized text={"Small steps. "}/><span><Localized text={"Real connections."}/></span></h1><p className="collection-subtitle"><Localized text={"Your local demo inquiry and report inbox. No external delivery is configured."}/></p>
    {loading ? <LoaderCircle className="spin"/> : user?.role !== "broker" && user?.role !== "admin" ? <div className="empty-state"><LockKeyhole size={32}/><h2><Localized text={"A space for brokers."}/></h2><p><Localized text={"Broker or admin access is required. Ordinary users cannot access inquiries."}/></p>{!user && <button className="button primary" onClick={openAuth}><Localized text={"Sign in"}/><ArrowRight size={16}/></button>}</div> : <>
      <div className="workspace-heading"><h2>{data?.leads.length ?? "—"}<Localized text={" demo inquiries"}/></h2><button className="button" disabled={busy} onClick={load}><RefreshCw size={16} className={busy ? "spin" : ""}/><Localized text={"Refresh"}/></button></div>
      {error && <p role="alert" className="form-error">{t(error)}</p>}
      {data && data.leads.length === 0 && <div className="empty-state"><Inbox size={30}/><h2><Localized text={"A clear inbox. A fresh beginning."}/></h2><p><Localized text={"Requests submitted from property pages appear here."}/></p></div>}
      <div className="lead-list">{data?.leads.map(l => <article key={l.id} className="lead-card"><div className="lead-top"><span className={`lead-status lead-${l.status}`}>{t(l.status)}</span><span>{new Date(l.createdAt).toLocaleString(numberLocale(language))}</span></div><h3>{l.name} <span>· {l.kind === "tour" ? t("Tour request") : t("Contact request")}</span></h3><Link href={`/homes/${l.listingId}`}>{findListing(l.listingId)?.address ?? l.listingId}</Link><p>{l.message}</p><div className="lead-contact"><a href={`mailto:${l.email}`}>{l.email}</a><span>{l.phone || "No phone provided"}</span>{l.tourDate && <span><Localized text={"Requested date: "}/>{l.tourDate}<Localized text={" (not confirmed)"}/></span>}</div><label className="lead-update"><Localized text={"Follow-up status"}/><select value={l.status} onChange={async (e) => {
                    try {
                        await api(`workspace/${l.id}`, "PATCH", { status: e.target.value });
                        await load();
                        notify("Follow-up status updated.");
                    }
                    catch (e) {
                        notify(e instanceof Error ? e.message : "Unable to update status.", true);
                    }
                }}><option value="new"><Localized text={"New"}/></option><option value="contacted"><Localized text={"Contacted"}/></option><option value="closed"><Localized text={"Closed"}/></option></select></label><p className="small muted"><Localized text={"Stored locally \u00B7 Not delivered externally \u00B7 Reference "}/>{l.id.slice(0, 8)}</p></article>)}</div>
      <h2 className="workspace-reports-title"><Localized text={"Listing reports"}/></h2>{data?.reports.length === 0 && <p className="muted"><Localized text={"No demo reports submitted."}/></p>}
      {data?.reports.map(r => <article className="lead-card" key={r.id}><h3>{t(r.reason)}</h3><Link href={`/homes/${r.listingId}`}>{findListing(r.listingId)?.address ?? r.listingId}</Link><p>{r.details}</p><span className="small muted"><Localized text={"Reference "}/>{r.id.slice(0, 8)} · {new Date(r.createdAt).toLocaleString(numberLocale(language))}</span></article>)}
    </>}
  </main>;
}
