import { randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "./http";
import { importBrowsers, type ImportBrowserSessions } from "./property-import-sessions";
import { importRemotePhotos } from "./property-import-photos";
import { storiaImportBatchSize, type PropertyImportPreview, type PropertyImportReview, type PropertyImportRun } from "./property-import-types";
import { imobiliareImportProvider, storiaImportProvider, type PropertyImportProvider } from "./property-import-provider";
import { listingInputSchema } from "./property-schema";
import { importedDraftInput, publishImportedProperty } from "./property-import-publish";
import type { Records, RecordRow } from "./records";

const stateSchema = z.object({
  searchUrl: z.string(), queue: z.array(z.string()), nextUrl: z.string().optional(), pages: z.array(z.string()),
  imported: z.number(), published: z.number(), review: z.number(), duplicates: z.number(),
  currentUrl: z.string(), message: z.string(), lastNavigation: z.number(), lease: z.number(),
  limit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});
type State = z.infer<typeof stateSchema>;
type Audit = (action: string, target: string) => Promise<void>;
const lockKey = "property-import-browser-worker";
const leaseMs = 10 * 60_000;
const message = (error: unknown) => error instanceof Error ? error.message : "The property import failed.";
const isBlocked = (error: unknown) => /blocked|access denied|captcha|challenge|HTTP (?:401|403|429)|verify you are human/i.test(message(error));
const reviewSchema = z.object({
  preview: z.custom<PropertyImportPreview>(value => !!value && typeof value === "object" && "sourceId" in value && "draft" in value),
  description: z.string(), error: z.string().optional(),
});
function factualDescription(draft: NonNullable<PropertyImportPreview["draft"]>) {
  const facts = [`${draft.type} ${draft.mode === "rent" ? "for rent" : "for sale"}.`];
  if (draft.city) facts.push(`Location: ${draft.city}.`);
  if (draft.price) facts.push(`Asking price: EUR ${draft.price}.`);
  if (typeof draft.details.usableAreaSqm === "number") facts.push(`Usable area: ${draft.details.usableAreaSqm} square metres.`);
  if (typeof draft.details.plotAreaSqm === "number") facts.push(`Land area: ${draft.details.plotAreaSqm} square metres.`);
  if (typeof draft.details.rooms === "number") facts.push(`Rooms: ${draft.details.rooms}.`);
  return facts.join(" ");
}

export class PropertyImportRuns {
  private running = new Map<string, Promise<void>>();
  constructor(private browsers: Pick<ImportBrowserSessions, "status" | "automate"> = importBrowsers,
    private intervalMs = 60_000, private photos = importRemotePhotos, private publish = publishImportedProperty,
    private provider: PropertyImportProvider = imobiliareImportProvider,
    private options: { concurrency?: number; batchSize?: number; autoPublish?: boolean } = {}) {
    z.number().int().min(1).max(4).parse(options.concurrency ?? 1);
    z.number().int().min(1).max(storiaImportBatchSize).parse(options.batchSize ?? 500);
  }
  private get batchSize() { return this.options.batchSize ?? 500; }

  private async owned(store: Records, owner: string, id: string) {
    const row = await store.get("property_import_runs", { id, owner_id: owner });
    if (!row || !this.provider.isSearchUrl(stateSchema.parse(JSON.parse(String(row.payload))).searchUrl))
      throw new HttpError(404, "Import run not found.");
    return row;
  }
  private async lock(store: Records, lease: number) {
    if (this.running.size) throw new HttpError(409, "A browser import is still running. Wait for the current property to finish.");
    await store.operation(async tx => {
      const existing = await tx.get("rate_limits", { key: lockKey });
      if (existing && Number(existing.resets) > Date.now())
        throw new HttpError(409, "Another import worker holds the browser lease. After a server restart, wait up to ten minutes before resuming.");
      const row = { count: lease, resets: Date.now() + leaseMs };
      if (existing) {
        if (!await tx.update("rate_limits", { key: lockKey, count: existing.count, resets: existing.resets }, row))
          throw new HttpError(409, "Another import worker started first.");
      } else if (!await tx.insert("rate_limits", { key: lockKey, ...row }, true))
        throw new HttpError(409, "Another import worker started first.");
    });
  }
  private async unlock(store: Records, lease: number) {
    await store.remove("rate_limits", { key: lockKey, count: lease });
  }
  private async summary(row: RecordRow): Promise<PropertyImportRun> {
    const state = stateSchema.parse(JSON.parse(String(row.payload)));
    return {
      id: String(row.id), status: z.enum(["running", "paused", "blocked", "completed", "stopped"]).parse(row.status),
      searchUrl: state.searchUrl, imported: state.imported, published: state.published, review: state.review,
      duplicates: state.duplicates, message: state.message, currentUrl: state.currentUrl,
      active: this.running.has(String(row.id)), limit: state.limit ?? this.batchSize,
    };
  }
  async list(store: Records, owner: string) {
    const rows = await store.all("property_import_runs", { where: { owner_id: owner }, order: [["created_at", "desc"]] });
    return Promise.all(rows.filter(row => this.provider.isSearchUrl(stateSchema.parse(JSON.parse(String(row.payload))).searchUrl))
      .slice(0, 10).map(row => this.summary(row)));
  }
  async detail(store: Records, owner: string, id: string, page = 0) {
    const row = await this.owned(store, owner, id);
    const items = await store.all("property_import_items", { where: { run_id: id, owner_id: owner }, order: [["created_at", "asc"]] });
    const review = items.filter(item => item.status === "review");
    const run = await this.summary(row);
    run.published = items.filter(item => item.status === "published").length;
    run.review = review.length;
    run.imported = run.published + run.review;
    return { run, reviews: review.slice(page * 10, page * 10 + 10).map(item => ({ id: String(item.id), ...reviewSchema.parse(JSON.parse(String(item.payload))) }) satisfies PropertyImportReview),
      totalReview: review.length, page };
  }
  async start(store: Records, owner: string, token: string, audit: Audit) {
    const browser = await this.browsers.status(token);
    if (!browser || !this.provider.isSearchUrl(browser.currentUrl) || browser.state === "ambiguous" || browser.state === "blocked")
      throw new HttpError(422, `Open a ${this.provider.name} search-results page in the property browser first.`);
    const id = randomUUID(), now = new Date().toISOString();
    const state: State = {
      searchUrl: browser.currentUrl!, queue: [], nextUrl: browser.currentUrl!, pages: [],
      imported: 0, published: 0, review: 0, duplicates: 0, currentUrl: browser.currentUrl!,
      message: "Reading the search results already open in your browser.", lastNavigation: Date.now(), lease: randomInt(1, 2 ** 47),
      limit: this.batchSize,
    };
    await this.lock(store, state.lease);
    try {
      await store.insert("property_import_runs", { id, owner_id: owner, status: "running", payload: JSON.stringify(state), created_at: now, updated_at: now });
      await audit("start-property-search-import", state.searchUrl);
      this.launch(store, owner, token, id, state, audit);
    } catch (error) { await this.unlock(store, state.lease); throw error; }
    return id;
  }
  async control(store: Records, owner: string, token: string, id: string, action: "pause" | "resume" | "stop" | "continue", audit: Audit) {
    const row = await this.owned(store, owner, id);
    const state = stateSchema.parse(JSON.parse(String(row.payload)));
    state.limit ??= this.batchSize;
    if (action === "continue") {
      if (row.status !== "completed" || state.imported < state.limit || (!state.queue.length && !state.nextUrl))
        throw new HttpError(409, "There is no completed batch with remaining search results to continue.");
      state.limit = z.number().int().max(Number.MAX_SAFE_INTEGER).parse(state.limit + this.batchSize);
    } else if (["completed", "stopped"].includes(String(row.status))) throw new HttpError(409, "This import run has finished.");
    if (action === "resume" || action === "continue") {
      if (!await this.browsers.status(token)) throw new HttpError(409, "Open a property browser first. A closed or expired browser cannot be imported.");
      state.lease = randomInt(1, 2 ** 47);
      await this.lock(store, state.lease);
      try {
        await store.update("property_import_runs", { id, owner_id: owner }, { status: "running", payload: JSON.stringify(state), updated_at: new Date().toISOString() });
        this.launch(store, owner, token, id, state, audit);
      } catch (error) { await this.unlock(store, state.lease); throw error; }
    } else await store.update("property_import_runs", { id, owner_id: owner }, { status: action === "pause" ? "paused" : "stopped", updated_at: new Date().toISOString() });
    await audit(`${action}-property-search-import`, id);
  }
  async wait(id: string) { await this.running.get(id); }

  private launch(store: Records, owner: string, token: string, id: string, state: State, audit: Audit) {
    const work = this.execute(store, owner, token, id, state, audit).catch(error => {
      console.error("Unable to persist property import progress", error);
    }).finally(() => { this.running.delete(id); });
    this.running.set(id, work);
  }
  private async execute(store: Records, owner: string, token: string, id: string, state: State, audit: Audit) {
    state.limit ??= this.batchSize;
    let writes: Promise<unknown> = Promise.resolve();
    const save = (status?: PropertyImportRun["status"]) => {
      writes = writes.then(() => store.update("property_import_runs", { id, owner_id: owner, ...(status ? { status: "running" } : {}) }, {
        payload: JSON.stringify(state), updated_at: new Date().toISOString(), ...(status ? { status } : {}),
      }));
      return writes;
    };
    let workerError: unknown;
    const check = async () => {
      if (workerError !== undefined) throw workerError;
      if ((await this.owned(store, owner, id)).status !== "running") return false;
      const session = await store.get("sessions", { token, user_id: owner, expires: { gt: Date.now() }, impersonated_user_id: null });
      if (!session || (await store.get("users", { id: owner }))?.role !== "admin")
        throw new HttpError(403, "The admin login expired or changed. Sign in as admin before resuming the import.");
      if (!await store.update("rate_limits", { key: lockKey, count: state.lease }, { resets: Date.now() + leaseMs }))
        throw new HttpError(409, "The import worker lost its lease. Resume the run before importing more properties.");
      return true;
    };
    try {
      const previous = await store.all("property_import_items", { where: { run_id: id, owner_id: owner } });
      for (const item of previous.filter(item => item.status === "transforming")) {
        const interrupted = reviewSchema.parse(JSON.parse(String(item.payload)));
        interrupted.error = "Photo processing was interrupted. Check the stored photos and complete this property manually.";
        await store.update("property_import_items", { id: item.id, run_id: id }, {
          status: "review", payload: JSON.stringify(interrupted), updated_at: new Date().toISOString(),
        });
        item.status = "review";
      }
      state.published = previous.filter(item => item.status === "published").length;
      state.review = previous.filter(item => item.status === "review").length;
      state.imported = state.published + state.review;
      const retries = new Map<string, RecordRow>();
      if (this.options.autoPublish) {
        for (const row of previous.filter(item => item.status === "review")) {
          if (!await check()) return;
          const item = reviewSchema.parse(JSON.parse(String(row.payload)));
          if (!item.preview.draft) throw new HttpError(422, "A saved import has no property facts.");
          if (!item.preview.draft.photos.length && item.preview.photoCount > 0) {
            retries.set(String(row.id), row);
            if (!state.queue.includes(String(row.source_url))) state.queue.unshift(String(row.source_url));
          } else {
            const input = importedDraftInput(item.preview.sourceUrl, item.preview.draft, item.description);
            await this.publish(store, owner, item.preview.sourceUrl, input, audit, this.provider.source, true);
            state.published++; state.review--;
          }
        }
        await save();
      }
      await this.browsers.automate(token, async (page, capture) => {
        const pending = new Set<Promise<void>>();
        const visit = async (url: string) => {
          while (Date.now() - state.lastNavigation < this.intervalMs) {
            if (!await check()) return false;
            await new Promise(resolve => setTimeout(resolve, Math.min(1000, this.intervalMs - (Date.now() - state.lastNavigation))));
          }
          if (!await check()) return false;
          if ((await this.browsers.status(token))?.state === "blocked")
            throw new HttpError(422, "Source access is blocked. Finish opening it normally in the browser before resuming; no retry was attempted.");
          state.lastNavigation = Date.now(); state.currentUrl = url;
          await save();
          const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
          if (!response || !response.ok()) throw new HttpError(422, `Source page access failed (HTTP ${response?.status() ?? "unknown"}). No retry was attempted.`);
          if (/attention required|just a moment|access denied|verify you are human|captcha/i.test(await page.title()))
            throw new HttpError(422, "Source access is blocked. The import is paused; no retry was attempted.");
          return true;
        };
        try { while (await check()) {
          if (pending.size >= (this.options.concurrency ?? 1)) { await Promise.race(pending); continue; }
          const retrying = state.queue[0] && retries.has(this.provider.source(state.queue[0]).listingId);
          if (state.imported >= state.limit! && !retrying) {
            await Promise.all(pending);
            if (!await check()) return;
            state.message = state.queue.length || state.nextUrl ? "Batch limit reached. Continue to import the next batch." : "All available search results have been processed.";
            await save("completed"); return;
          }
          if (!state.queue.length) {
            if (!state.nextUrl) {
              await Promise.all(pending);
              if (!await check()) return;
              state.message = "All available search results have been processed."; await save("completed"); return;
            }
            if (state.pages.includes(state.nextUrl)) throw new HttpError(422, "Search pagination repeated a page. The import is paused.");
            if (!this.options.autoPublish && state.pages.length >= 1000) throw new HttpError(422, "The search reached 1,000 result pages. Narrow the search before continuing.");
            const target = state.nextUrl;
            if (page.url() !== target && !await visit(target)) return;
            if ((await this.browsers.status(token))?.state === "blocked")
              throw new HttpError(422, "Source access is blocked. The import is paused; no retry was attempted.");
            const currentUrl = page.url();
            if (currentUrl !== target) throw new HttpError(422, "The browser search changed during import. The import is paused.");
            const search = this.provider.search(await page.content(), currentUrl);
            if (page.url() !== currentUrl) throw new HttpError(422, "The browser search changed during import. The import is paused.");
            state.queue = search.listings; state.nextUrl = search.nextUrl; state.pages.push(target);
            await save();
            if (!state.queue.length) continue;
          }
          const source = this.provider.source(state.queue[0]);
          const claimed = await store.operation(async tx => {
            if (await tx.get("property_listings", { id: source.listingId })) return false;
            const existing = await tx.get("property_import_items", { id: source.listingId });
            if (existing && existing.status !== "processing" && !retries.has(source.listingId)) return false;
            if (existing) {
              await tx.update("property_import_items", { id: source.listingId, status: existing.status },
                { status: "processing", owner_id: owner, run_id: id, source_url: source.sourceUrl, updated_at: new Date().toISOString() });
              return true;
            }
            const now = new Date().toISOString();
            return !!await tx.insert("property_import_items", { id: source.listingId, owner_id: owner, run_id: id,
              source_url: source.sourceUrl, payload: "{}", status: "processing", created_at: now, updated_at: now }, true);
          });
          if (!claimed) {
            state.duplicates++; state.queue.shift(); await save(); continue;
          }
          let factsSaved = false;
          try {
            state.message = this.options.concurrency && this.options.concurrency > 1
              ? "Importing properties with concurrent photo workers."
              : "Importing properties one by one. Source-page visits are at least 60 seconds apart.";
            state.currentUrl = source.sourceUrl;
            await save();
            if (page.url() !== source.sourceUrl && !await visit(source.sourceUrl)) {
              if (retries.has(source.listingId)) await store.update("property_import_items", { id: source.listingId }, { status: "review" });
              else await store.remove("property_import_items", { id: source.listingId, run_id: id, status: "processing" });
              return;
            }
            const captured = await capture();
            if (captured.source.listingId !== source.listingId) throw new HttpError(422, "The source redirected to a different property.");
            const result = captured.result;
            const description = factualDescription(result.draft);
            const preview: PropertyImportPreview = { ...source, existing: false, draft: result.draft,
              missing: [...new Set([...result.missing.filter(label => label !== "Description"), "Photos"])], warnings: result.warnings, photoCount: result.photoCount };
            const item: Omit<PropertyImportReview, "id"> = { preview, description };
            const writeItem = async (status = "review") => {
              await store.update("property_import_items", { id: source.listingId, run_id: id, owner_id: owner },
                { status, payload: JSON.stringify(item), updated_at: new Date().toISOString() });
            };
            await writeItem("transforming"); factsSaved = true;
            if (!retries.has(source.listingId)) { state.imported++; state.review++; }
            const processPhotos = async () => { try {
              if (!await check()) { await writeItem(); return; }
              result.draft.photos = result.photos.length ? await this.photos(owner, result.photos, undefined, this.provider.photoUrl) : [];
              for (const photo of result.draft.photos) await audit("import-transformed-photo", photo);
              const parsed = listingInputSchema.safeParse({ ...result.draft, schemaVersion: 2, description, highlights: [] });
              preview.missing = parsed.success ? [] : [...new Set(parsed.error.issues.map(issue => issue.path.join(".")))];
              if ((parsed.success || this.options.autoPublish) && await check()) {
                const input = this.options.autoPublish ? importedDraftInput(source.sourceUrl, result.draft, description)
                  : listingInputSchema.parse({ ...result.draft, schemaVersion: 2, description, highlights: [] });
                await this.publish(store, owner, source.sourceUrl, input, audit, this.provider.source, this.options.autoPublish ?? false);
                state.published++; state.review--;
              } else await writeItem();
            } catch (error) {
              item.error = message(error); await writeItem(); throw error;
            } finally { await save(); } };
            const work = processPhotos().catch(error => { workerError ??= error; }).finally(() => { pending.delete(work); });
            pending.add(work);
          } catch (error) {
            if (factsSaved) state.queue.shift();
            else if (retries.has(source.listingId)) await store.update("property_import_items", { id: source.listingId }, {
              status: "review", payload: String(retries.get(source.listingId)!.payload),
            });
            else await store.remove("property_import_items", { id: source.listingId, run_id: id, status: "processing" });
            throw error;
          }
          state.queue.shift(); await save();
        } } finally { await Promise.all(pending); }
        if (workerError !== undefined) throw workerError;
      }, this.provider);
    } catch (error) {
      console.error("Property search import paused", error);
      state.message = message(error);
      const row = await store.get("property_import_runs", { id, owner_id: owner });
      await save(row?.status === "running" ? isBlocked(error) ? "blocked" : "paused" : undefined);
    } finally { await this.unlock(store, state.lease); }
  }
}

const globalRuns = globalThis as typeof globalThis & {
  homeAtlasPropertyImportRuns?: PropertyImportRuns; homeAtlasStoriaImportRuns?: PropertyImportRuns;
};
export const propertyImportRuns = globalRuns.homeAtlasPropertyImportRuns ??= new PropertyImportRuns();
export const storiaPropertyImportRuns = globalRuns.homeAtlasStoriaImportRuns ??= new PropertyImportRuns(
  importBrowsers, 0, importRemotePhotos, publishImportedProperty, storiaImportProvider,
  { concurrency: 3, batchSize: storiaImportBatchSize, autoPublish: true });
