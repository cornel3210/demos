"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Download, ExternalLink, LoaderCircle, X } from "lucide-react";
import { isStoriaSearchUrl, type PropertyImportBrowserStatus, type PropertyImportReview, type PropertyImportRun } from "@/lib/property-import-types";
import { api } from "./provider";
import { PropertyForm } from "./listing-editor";
import { useMarket } from "./market-provider";

type Detail = { run: PropertyImportRun; reviews: PropertyImportReview[]; totalReview: number; page: number };
export function PropertyImporter() {
  const { t } = useMarket();
  const [controls, setControls] = useState(false);
  const [browser, setBrowser] = useState<PropertyImportBrowserStatus | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [runs, setRuns] = useState<PropertyImportRun[]>([]);
  const [runId, setRunId] = useState("");
  const [detail, setDetail] = useState<Detail>();
  const [review, setReview] = useState<PropertyImportReview>();
  const [reviewPage, setReviewPage] = useState(0);
  const revision = useRef(0);
  const invalidate = useCallback(() => { ++revision.current; }, []);
  const refresh = useCallback(async () => {
    const generation = revision.current;
    const [status, history, progress] = await Promise.all([
      api<{ browser: PropertyImportBrowserStatus | null }>("admin/storia-imports/browser"),
      api<{ runs: PropertyImportRun[] }>("admin/storia-imports/runs"),
      runId ? api<Detail>(`admin/storia-imports/runs/${runId}?page=${reviewPage}`) : Promise.resolve(undefined),
    ]);
    if (generation !== revision.current) return;
    setBrowser(status.browser); setRuns(history.runs); setDetail(progress);
  }, [runId, reviewPage]);
  useEffect(() => {
    let active = true, pending = false;
    const poll = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try { await refresh(); }
      catch (error) { if (active) setError(error instanceof Error ? error.message : "Unable to check import progress."); }
      finally { pending = false; }
    };
    void poll();
    const timer = setInterval(() => { void poll(); }, 5000);
    window.addEventListener("focus", poll);
    return () => { active = false; invalidate(); clearInterval(timer); window.removeEventListener("focus", poll); };
  }, [refresh, invalidate]);
  const activeRun = runs.find(run => run.active);
  const action = async (operation: () => Promise<void>) => {
    invalidate(); setBusy(true); setError("");
    try { await operation(); }
    catch (error) { setError(error instanceof Error ? error.message : "Unable to manage the property import."); }
    finally { setBusy(false); await refresh().catch(error => setError(error instanceof Error ? error.message : "Unable to check import progress.")); }
  };
  return <section className="property-importer" aria-labelledby="property-import-heading">
    <h2 id="property-import-heading"><Download size={22}/>{t("Import from storia.ro")}</h2>
    <button type="button" className="button primary" disabled={busy || browser === undefined} onClick={() => {
      setControls(true);
      if (!browser) void action(async () => {
        const result = await api<{ browser: PropertyImportBrowserStatus }>("admin/storia-imports/browser/search", "POST", {});
        setBrowser(result.browser);
      });
    }}>{busy ? <LoaderCircle size={16} className="spin"/> : <ExternalLink size={16}/>} {t("Open browser control")}</button>
    {error && <p className="form-error" role="alert">{t(error)}</p>}
    {controls && <div className="form-stack import-browser-control">
      <div className="import-browser-actions">
        <h3>{t("Browser control")}</h3>
        <button type="button" className="button" aria-label={t("Hide browser control")} onClick={() => setControls(false)}><X size={16}/></button>
      </div>
      <p>{t("Search on storia.ro in the new browser window. Set your location, property type and other filters there, then import the returned results.")}</p>
      <p className="small muted">{t("The browser opens on the computer running this application. Keep one tab open while importing.")}</p>
      {browser?.currentUrl && <p className="small import-source">{t("Source")}: {browser.currentUrl}</p>}
      {browser?.state === "blocked" && <p className="callout">{t("The source is blocking this page. Finish opening it normally in the browser; imports do not bypass blocks or retry automatically.")}</p>}
      <form className="form-stack" onSubmit={event => {
        event.preventDefault();
        void action(async () => {
          const result = await api<{ id: string }>("admin/storia-imports/runs", "POST", { confirmed: true });
          setRunId(result.id); setReviewPage(0); setReview(undefined);
        });
      }}>
        <div className="import-browser-actions">
          <button className="button primary" disabled={busy || !!activeRun || browser?.state === "blocked" || !isStoriaSearchUrl(browser?.currentUrl)}>
            <Download size={16}/>{t("Import search results (up to 10,000 new properties)")}
          </button>
          <button type="button" className="button" disabled={busy || !!activeRun || !browser} onClick={() => {
            void action(async () => { await api("admin/storia-imports/browser", "DELETE"); setBrowser(null); });
          }}>{t("Close browser")}</button>
        </div>
      </form>
      <p className="small muted">{t("Listings publish automatically, with missing facts shown as unknown. Three photo workers run concurrently. Previously imported listings are skipped before downloads. Continue with another 10,000 when a batch finishes.")}</p>
      {runs.length > 0 && <label>{t("Import runs")}<select value={runId} onChange={event => {
        invalidate(); setRunId(event.target.value); setReviewPage(0); setReview(undefined);
      }}><option value="">{t("Select an import run")}</option>{runs.map(run => <option key={run.id} value={run.id}>{t(run.status)}: {run.imported}/{run.limit} — {run.searchUrl}</option>)}</select></label>}
      {detail && <div className="form-stack import-run-progress" role="status">
        <h3>{t("Import progress")}: {detail.run.imported} / {detail.run.limit}</h3>
        <p>{t("Published")}: {detail.run.published} · {t("Needs review")}: {detail.run.review} · {t("Skipped duplicates")}: {detail.run.duplicates}</p>
        <p>{t(detail.run.status)}: {t(detail.run.message)}</p>
        {detail.run.status === "running" && !detail.run.active && <p className="callout">{t("The worker is not running on this server. Reopen the browser and resume after the previous worker lease expires.")}</p>}
        <p className="small import-source">{detail.run.currentUrl}</p>
        <div className="import-browser-actions">{(["pause", "resume", "stop"] as const).map(command => <button key={command} type="button" className="button"
          disabled={busy || ["completed", "stopped"].includes(detail.run.status) || (command === "resume" ? detail.run.active || !browser : command === "pause" && detail.run.status !== "running")}
          onClick={() => { void action(async () => { await api(`admin/storia-imports/runs/${detail.run.id}/${command}`, "POST", {}); }); }}>
          {t(command === "pause" ? "Pause import" : command === "resume" ? "Resume import" : "Stop import")}
        </button>)}
          {detail.run.status === "completed" && detail.run.imported >= detail.run.limit && detail.run.message === "Batch limit reached. Continue to import the next batch." &&
            <button type="button" className="button primary" disabled={busy || detail.run.active || !browser} onClick={() => {
              void action(async () => { await api(`admin/storia-imports/runs/${detail.run.id}/continue`, "POST", {}); });
            }}>{t("Continue with another 10,000")}</button>}
        </div>
        {detail.reviews.length > 0 && <div className="form-stack">
          <h3>{t("Incomplete properties")}</h3>
          {detail.reviews.map(item => <button key={item.id} type="button" className="button import-review-button" onClick={() => setReview(item)}>
            {t("Review property")}: {item.preview.sourceId}{item.error ? ` — ${t(item.error)}` : ""}
          </button>)}
          <div className="import-browser-actions">
            <button type="button" className="button" disabled={reviewPage === 0} onClick={() => setReviewPage(page => page - 1)}>{t("Previous")}</button>
            <button type="button" className="button" disabled={(reviewPage + 1) * 10 >= detail.totalReview} onClick={() => setReviewPage(page => page + 1)}>{t("Next")}</button>
          </div>
        </div>}
      </div>}
      {review?.preview.draft && <div className="import-review">
        <h3>{t("Complete missing details")}</h3>
        {review.error && <p className="form-error">{t(review.error)}</p>}
        <p className="small import-source">{t("Source")}: {review.preview.sourceUrl}</p>
        <p>{t("Complete or review")}: {review.preview.missing.map(label => t(label)).join(", ")}</p>
        <PropertyForm key={review.id} imported={{ sourceUrl: review.preview.sourceUrl, draft: review.preview.draft, description: review.description, apiBase: "admin/storia-imports" }}/>
      </div>}
    </div>}
  </section>;
}
