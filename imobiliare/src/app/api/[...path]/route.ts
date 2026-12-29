import { NextRequest, NextResponse } from "next/server";
import { z, ZodError } from "zod";
import { createHash, randomBytes } from "node:crypto";
import { hashPassword, leadSchema, profileSchema, recordAudit, savedSchema, userFromRecord } from "@/lib/db";
import { records } from "@/lib/persistence";
import { createSession, currentSession, currentUser, deleteSession, impersonate, tokenHash, verifyPassword } from "@/lib/auth";
import { assignSampleProperties, ownedListing, ownedListings, publicInventory, publicListing } from "@/lib/property-store";
import { listingInputSchema, propertyIdSchema } from "@/lib/property-schema";
import { allSampleListings as sampleListings, samplePhotoSources } from "@/lib/listings";
import { marketConfig } from "@/lib/market-config";
import { listingMarket } from "@/lib/market";
import { profileDetailsSchema } from "@/lib/profile";
import { HttpError, boundedBody } from "@/lib/http";
import { copyOwnedImage, readStoredImage, requireOwnedImages, uploadImage } from "@/lib/media";
import { readImageFile } from "@/lib/media-files";
import { conversationDetail, listConversations, messageInput, readConversation, sendMessage, startConversation } from "@/lib/messaging";
import { parseFilters, searchListings, serializeFilters } from "@/lib/search";
import { authConfig } from "@/lib/auth-config";
import { entraStartSchema, finishEntra, startEntra } from "@/lib/entra";
import { runtimeConfig } from "@/lib/runtime-config";
import { socialConfig } from "@/lib/social-config";
import { socialProviderNames } from "@/lib/social-types";
import { appleCallbackPost, finishSocial, sendCodeSchema, sendSocialCode, socialPendingStatus,
  socialSessionProvider, socialStartSchema, startSocial, verifyCodeSchema, verifySocialCode } from "@/lib/social-auth";
import { rateLimit } from "@/lib/auth-rate-limit";
import { importSource, maxImportHtmlBytes, parseImportHtml } from "@/lib/property-import-source";
import { fetchImportPage } from "@/lib/property-import-browser";
import { importBrowsers } from "@/lib/property-import-sessions";
import { importRemotePhotos, storeImportedPhotos } from "@/lib/property-import-photos";
import type { PropertyImportPreview } from "@/lib/property-import-types";
import { maxImageBytes } from "@/lib/media-files";
import { publishImportedProperty } from "@/lib/property-import-publish";
import { propertyImportRuns, storiaPropertyImportRuns } from "@/lib/property-import-runs";
import { imobiliareImportProvider, storiaImportProvider } from "@/lib/property-import-provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
async function body(req: NextRequest, limit = 16000) {
  const text = (await boundedBody(req, limit)).toString("utf8");
  try { return JSON.parse(text); }
  catch { throw new HttpError(400, "Invalid JSON request."); }
}
const credentials = z.object({
  email: z.email().max(254).transform(v => v.toLowerCase().trim()),
  password: z.string().min(12, "Use at least 12 characters for your password.").max(128),
  name: z.string().trim().min(2).max(80).optional(),
});
const inquiry = z.object({
  listingId: z.string().max(100), name: z.string().trim().min(2).max(80),
  email: z.email().max(254), phone: z.string().trim().max(30).default(""),
  message: z.string().trim().min(5, "Please add a message of at least 5 characters.").max(2000),
  kind: z.enum(["contact", "tour"]), tourDate: z.iso.date().nullable().default(null),
  acknowledged: z.literal(true, { error: "Please acknowledge that this is a demo inquiry." }),
}).refine(v => v.kind !== "tour" || (!!v.tourDate && v.tourDate >= new Date().toISOString().slice(0, 10)), {
  message: "Choose today or a future date for your tour request.", path: ["tourDate"],
});

async function handle(req: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  const route = path.join("/");
  try {
    const auth = authConfig();
    const social = socialConfig();
    if (route === "auth/social/apple/callback" && req.method === "POST") return await appleCallbackPost(req);
    if (req.method !== "GET") {
      const origin = req.headers.get("origin");
      const deployment = runtimeConfig();
      const expectedOrigin = deployment.mode === "aks" ? deployment.appUrl :
        auth.provider === "entra" ? auth.appUrl : social.enabled ? social.appUrl : `${req.nextUrl.protocol}//${req.headers.get("host")}`;
      if (!origin || origin !== expectedOrigin) throw new HttpError(403, "Request origin is not allowed.");
    }
    if (route === "auth/config" && req.method === "GET") return json({ provider: auth.provider });
    if (route === "auth/social/config" && req.method === "GET") {
      return json({ providers: social.enabled ? social.providers.map(provider => provider.name) : [] });
    }
    if (route === "auth/social/session" && req.method === "GET") return json(await socialSessionProvider());
    if (route === "auth/social/start" && req.method === "POST") {
      await rateLimit(`social-start:${tokenHash(req.headers.get("x-forwarded-for") || "shared")}`, 60);
      return json(await startSocial(socialStartSchema.parse(await body(req))));
    }
    if (path.length === 4 && path[0] === "auth" && path[1] === "social" && path[3] === "callback" && req.method === "GET") {
      return await finishSocial(req, z.enum(socialProviderNames).parse(path[2]));
    }
    if (route === "auth/social/pending" && req.method === "GET") return json(await socialPendingStatus());
    if (route === "auth/social/send-code" && req.method === "POST") {
      await rateLimit(`social-send:${tokenHash(req.headers.get("x-forwarded-for") || "shared")}`, 30);
      return json(await sendSocialCode(sendCodeSchema.parse(await body(req)).email));
    }
    if (route === "auth/social/verify-code" && req.method === "POST") {
      return json(await verifySocialCode(verifyCodeSchema.parse(await body(req)).code));
    }
    if (route === "auth/entra/start" && req.method === "POST") {
      if (auth.provider !== "entra") throw new HttpError(404, "Entra authentication is not enabled.");
      await rateLimit(`entra-start:${tokenHash(req.headers.get("x-forwarded-for") || "shared")}`, 60);
      return json(await startEntra(entraStartSchema.parse(await body(req))));
    }
    if (route === "auth/entra/callback" && req.method === "GET") return await finishEntra(req);
    if (route === "listings" && req.method === "GET") {
      return json({ listings: searchListings((await publicInventory()), parseFilters(req.nextUrl.searchParams, marketConfig().market)), demo: true });
    }
    if (path[0] === "sample-media" && path.length === 2 && req.method === "GET") {
      if (!samplePhotoSources.has(`/api/sample-media/${path[1]}`)) throw new HttpError(404, "Sample photo not found.");
      const bytes = await readImageFile(`samples/${path[1]}`);
      return new NextResponse(new Uint8Array(bytes), {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" },
      });
    }
    if (path[0] === "media" && path.length === 2 && req.method === "GET") {
      const id = z.uuid().parse(path[1]);
      const media = await readStoredImage(id);
      return new NextResponse(new Uint8Array(media.bytes), {
        headers: { "Content-Type": media.contentType, "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" },
      });
    }
    const connection = await records();
    const session = await currentSession();
    const user = session?.user ?? null;
    const impersonating = !!session && session.actor.id !== session.user.id;
    const audit = async (action: string, target: string) => {
      if (session) (await recordAudit(session.actor.id, session.user.id, action, target));
    };
    if (route === "media" && req.method === "POST") {
      if (!user) throw new HttpError(401, "Sign in to upload photos.");
      (await rateLimit(`upload:${user.id}`, 60));
      const result = await uploadImage(req, user.id);
      (await audit("upload-photo", result.url));
      return json(result, 201);
    }
    if (path[0] === "my-listings") {
      if (!user) throw new HttpError(401, "Sign in to manage your properties.");
      if (route === "my-listings" && req.method === "GET") return json({ listings: (await ownedListings(user.id)) });
      if (path.length === 2 && req.method === "GET") {
        const listing = (await ownedListing(path[1], user.id));
        if (!listing) throw new HttpError(404, "Your property was not found.");
        return json({ listing });
      }
      if ((route === "my-listings" && req.method === "POST") || (path.length === 2 && req.method === "PUT")) {
        const data = z.object({ listing: listingInputSchema, confirmed: z.literal(true, { error: "Confirm you are authorized to post this property." }) }).strict().parse(await body(req, 40000));
        const id = path[1] ?? crypto.randomUUID();
        (await rateLimit(`post-property:${user.id}`, 30));
        (await connection.operation(async store => {
          const existing = req.method === "PUT" ? (await ownedListing(id, user.id)) : undefined;
          if (req.method === "PUT" && !existing) throw new HttpError(404, "Your property was not found.");
          if (existing && listingMarket(existing) !== listingMarket(data.listing)) throw new HttpError(400, "A property's market cannot be changed. Create a new listing with prices in the new market's currency.");
          const samplePhotos = existing?.isSample ? sampleListings.find(listing => listing.id === id)?.photos ?? [] : [];
          (await requireOwnedImages(data.listing.photos, user.id, samplePhotos));
          const now = new Date().toISOString();
          if (req.method === "POST") await store.insert("property_listings", {
            id, owner_id: user.id, payload: JSON.stringify(data.listing), status: "active", created_at: now, updated_at: now,
          });
          else await store.update("property_listings", { id, owner_id: user.id }, { payload: JSON.stringify(data.listing), updated_at: now });
          (await audit(req.method === "POST" ? "publish-property" : "edit-property", id));
        }));
        return json({ listing: (await ownedListing(id, user.id)) }, req.method === "POST" ? 201 : 200);
      }
      if (path.length === 2 && req.method === "PATCH") {
        const { status } = z.object({ status: z.enum(["active", "withdrawn"]) }).strict().parse(await body(req));
        (await connection.operation(async store => {
          const result = await store.update("property_listings", { id: path[1], owner_id: user.id }, { status, updated_at: new Date().toISOString() });
          if (!result) throw new HttpError(404, "Your property was not found.");
          (await audit(status === "active" ? "publish-property" : "withdraw-property", path[1]));
        }));
        return json({ listing: (await ownedListing(path[1], user.id)) });
      }
      throw new HttpError(404, "Endpoint not found.");
    }
    if (path[0] === "conversations") {
      if (!user) throw new HttpError(401, "Sign in to use private messages.");
      if (route === "conversations" && req.method === "GET") {
        const page = z.coerce.number().int().min(0).max(100000).parse(req.nextUrl.searchParams.get("page") ?? 0);
        return json((await listConversations(user.id, page)));
      }
      if (route === "conversations" && req.method === "POST") {
        const { listingId, ...input } = messageInput.extend({ listingId: propertyIdSchema }).parse(await body(req));
        (await rateLimit(`message:${user.id}`, 120));
        return json((await startConversation(user.id, listingId, input, audit)), 201);
      }
      if (path.length === 2 && req.method === "GET") {
        const before = req.nextUrl.searchParams.get("before");
        return json((await conversationDetail(z.uuid().parse(path[1]), user.id, before === null ? undefined : z.coerce.number().int().positive().parse(before))));
      }
      if (path.length === 3 && path[2] === "messages" && req.method === "POST") {
        const input = messageInput.parse(await body(req));
        (await rateLimit(`message:${user.id}`, 120));
        return json((await sendMessage(z.uuid().parse(path[1]), user.id, input, audit)), 201);
      }
      if (path.length === 3 && path[2] === "read" && req.method === "POST") {
        const { throughId } = z.object({ throughId: z.number().int().positive() }).strict().parse(await body(req));
        (await readConversation(z.uuid().parse(path[1]), user.id, throughId));
        return json({ ok: true });
      }
      throw new HttpError(404, "Endpoint not found.");
    }
    if (route === "auth" && req.method === "POST") {
      if (auth.provider !== "local") throw new HttpError(403, "Local password login and signup are disabled. Continue with Entra External ID.");
      if (impersonating) throw new HttpError(409, "Return to admin or sign out completely before signing in to another account.");
      const input = z.object({ action: z.enum(["login", "signup"]) }).passthrough().parse(await body(req));
      const data = credentials.parse(input);
      (await rateLimit(`auth:${tokenHash(data.email)}`, 12));
      if (input.action === "signup") {
        if (!data.name) throw new HttpError(400, "Please enter your name.");
        if ((await connection.get("users", { email: data.email })))
          throw new HttpError(409, "Unable to register this email. Try signing in instead.");
        const id = crypto.randomUUID();
        const inserted = await connection.insert("users", { id, name: data.name, email: data.email, password: hashPassword(data.password), role: "user" }, true);
        if (!inserted) throw new HttpError(409, "Unable to register this email. Try signing in instead.");
        await createSession(id);
      } else {
        const row = await connection.get("users", { email: data.email });
        const local = row && !row.external_issuer;
        const valid = verifyPassword(data.password, local ? String(row.password) : `${"0".repeat(32)}:${"0".repeat(128)}`);
        if (!local || !valid) throw new HttpError(401, "Email or password is incorrect.");
        await createSession(String(row.id));
      }
      return json({ user: await currentUser() });
    }
    if (route === "logout" && req.method === "POST") {
      await deleteSession();
      return json({ ok: true });
    }
    if (route === "me" && req.method === "GET") {
      if (!user) return json({ user: null, favorites: [], searches: [], impersonator: null });
      return json({
        user,
        impersonator: impersonating ? { id: session.actor.id, name: session.actor.name, email: session.actor.email } : null,
        favorites: (await connection.all("favorites", { where: { user_id: user.id } })).map(r => String(r.listing_id)),
        searches: (await connection.all("saved_searches", { where: { user_id: user.id }, order: [["created_at", "desc"]] }))
          .map(r => savedSchema.parse({ ...r, createdAt: r.created_at })),
      });
    }
    if (path[0] === "admin") {
      if (!session || session.actor.role !== "admin") throw new HttpError(403, "Admin access is required.");
      if (route === "admin/impersonation" && req.method === "DELETE") {
        if (!impersonating) throw new HttpError(409, "There is no active impersonation.");
        (await impersonate(session, null));
        return json({ ok: true });
      }
      if (impersonating) throw new HttpError(403, "Return to admin before managing accounts or starting another impersonation.");
      const storia = path[1] === "storia-imports";
      const importRoute = storia ? route.replace(/^admin\/storia-imports(?=\/|$)/, "admin/property-imports") : route;
      const importProvider = storia ? storiaImportProvider : imobiliareImportProvider;
      const importRuns = storia ? storiaPropertyImportRuns : propertyImportRuns;
      if (importRoute === "admin/property-imports/browser/search" && req.method === "POST") {
        await rateLimit(`property-browser-open:${session.user.id}`, 10);
        const browser = await importBrowsers.openSearch(session.token, importProvider);
        await audit("open-property-search-browser", browser?.id ?? session.user.id);
        return json({ browser }, 201);
      }
      if (importRoute === "admin/property-imports/runs") {
        if (req.method === "GET") return json({ runs: await importRuns.list(connection, session.user.id) });
        if (req.method === "POST") {
          z.object({ confirmed: z.literal(true, { error: "Confirm you are authorized to import this listing and its photos." }) }).strict().parse(await body(req));
          await rateLimit(`property-search-import:${session.user.id}`, 20);
          const id = await importRuns.start(connection, session.user.id, session.token, audit);
          return json({ id }, 202);
        }
      }
      if (["property-imports", "storia-imports"].includes(path[1]) && path[2] === "runs" && path[3]) {
        const id = z.uuid().parse(path[3]);
        if (path.length === 4 && req.method === "GET") {
          const page = z.coerce.number().int().min(0).max(100).parse(req.nextUrl.searchParams.get("page") ?? 0);
          return json(await importRuns.detail(connection, session.user.id, id, page));
        }
        if (path.length === 5 && req.method === "POST") {
          const action = (storia ? z.enum(["pause", "resume", "stop", "continue"]) : z.enum(["pause", "resume", "stop"])).parse(path[4]);
          await importRuns.control(connection, session.user.id, session.token, id, action, audit);
          return json({ ok: true });
        }
      }
      if (importRoute === "admin/property-imports/browser") {
        if (req.method === "GET") return json({ browser: await importBrowsers.status(session.token) });
        if (req.method === "POST") {
          await rateLimit(`property-browser-open:${session.user.id}`, 10);
          const browser = await importBrowsers.open(session.token);
          await audit("open-property-browser", browser.id);
          return json({ browser }, 201);
        }
        if (req.method === "DELETE") {
          await importBrowsers.close(session.token);
          await audit("close-property-browser", session.user.id);
          return json({ ok: true });
        }
      }
      if (route === "admin/property-imports/browser/capture" && req.method === "POST") {
        z.object({ confirmed: z.literal(true, { error: "Confirm you are authorized to import this listing and its photos." }) }).strict().parse(await body(req));
        await rateLimit(`property-import:${session.user.id}`, 20);
        const capture = await importBrowsers.capture(session.token);
        const existing = !!await connection.get("property_listings", { id: capture.source.listingId });
        const result = capture.result;
        if (!result.missing.includes("Photos")) result.missing.push("Photos");
        await audit("preview-property-import", capture.source.sourceUrl);
        return json({
          captureId: capture.id,
          preview: { ...capture.source, existing, ...(existing ? {} : { draft: result.draft }),
            warnings: existing ? [] : result.warnings, missing: existing ? [] : result.missing, photoCount: result.photoCount } satisfies PropertyImportPreview,
        });
      }
      if (route === "admin/property-imports/browser/photos" && req.method === "POST") {
        const data = z.object({
          captureId: z.uuid(),
          confirmed: z.literal(true, { error: "Confirm you are authorized to import this listing and its photos." }),
        }).strict().parse(await body(req));
        await rateLimit(`property-import-photo:${session.user.id}`, 60);
        const photos = await importBrowsers.photos(session.token, data.captureId, urls => importRemotePhotos(session.user.id, urls));
        for (const photo of photos) await audit("import-transformed-photo", photo);
        return json({ photos });
      }
      if (route === "admin/property-imports/preview" && req.method === "POST") {
        const data = z.object({
          sourceUrl: z.string().max(1024), html: z.string().max(maxImportHtmlBytes).optional(),
          importPhotos: z.boolean().default(true),
          confirmed: z.literal(true, { error: "Confirm you are authorized to import this listing and its photos." }),
        }).strict().parse(await body(req, maxImportHtmlBytes * 2 + 4096));
        const source = importSource(data.sourceUrl);
        const existing = !!await connection.get("property_listings", { id: source.listingId });
        if (existing) return json({ ...source, existing, warnings: [], missing: [], photoCount: 0 } satisfies PropertyImportPreview);
        await rateLimit(`property-import:${session.user.id}`, 20);
        const html = data.html === undefined ? await fetchImportPage(source.sourceUrl) : data.html;
        const result = parseImportHtml(html, source.sourceUrl);
        if (data.importPhotos) {
          result.draft.photos = await importRemotePhotos(session.user.id, result.photos);
          for (const photo of result.draft.photos) await audit("import-transformed-photo", photo);
        }
        else {
          result.warnings.push("Source photos were not downloaded. Photos uploaded in this import form will still be transformed.");
          if (!result.missing.includes("Photos")) result.missing.push("Photos");
        }
        await audit("preview-property-import", source.sourceUrl);
        return json({ ...source, existing: false, draft: result.draft, warnings: result.warnings, missing: result.missing, photoCount: result.photoCount } satisfies PropertyImportPreview);
      }
      if (importRoute === "admin/property-imports/photos" && req.method === "POST") {
        await rateLimit(`property-import-photo:${session.user.id}`, 60);
        const contentType = req.headers.get("content-type") ?? "";
        if (!contentType.startsWith("multipart/form-data;")) throw new HttpError(400, "Upload an image using the photo chooser.");
        const bytes = await boundedBody(req, maxImageBytes + 16384);
        let form: FormData;
        try { form = await new Request(req.url, { method: "POST", headers: { "content-type": contentType }, body: bytes }).formData(); }
        catch { throw new HttpError(400, "Invalid image upload."); }
        const file = form.get("file");
        if (!(file instanceof File) || !file.size || file.size > maxImageBytes)
          throw new HttpError(400, "Choose a JPG, PNG or WebP image up to 5 MB.");
        const [url] = await storeImportedPhotos(session.user.id, [new Uint8Array(await file.arrayBuffer())]);
        await audit("import-transformed-photo", url);
        return json({ url }, 201);
      }
      if (importRoute === "admin/property-imports" && req.method === "POST") {
        const data = z.object({
          sourceUrl: z.string().max(1024), listing: listingInputSchema,
          confirmed: z.literal(true, { error: "Confirm you are authorized to post this property." }),
        }).strict().parse(await body(req, 42000));
        const source = importProvider.source(data.sourceUrl);
        if (data.listing.market !== "ro") throw new HttpError(400, `${importProvider.name} imports must use the Romanian market and EUR.`);
        await rateLimit(`post-property:${session.user.id}`, 30);
        await publishImportedProperty(connection, session.user.id, source.sourceUrl, data.listing, audit, importProvider.source);
        return json({ listing: await ownedListing(source.listingId, session.user.id) }, 201);
      }
      if (route === "admin/sample-properties" && req.method === "POST") {
        const { ownerId } = z.object({ ownerId: z.uuid() }).strict().parse(await body(req));
        return json((await assignSampleProperties(ownerId, audit)));
      }
      if (route === "admin/users" && req.method === "GET") {
        const query = z.object({
          q: z.string().trim().max(100).default(""),
          page: z.coerce.number().int().min(0).max(100000).default(0),
        }).parse(Object.fromEntries(req.nextUrl.searchParams));
        const users = (await connection.all("users")).filter(row => `${row.name} ${row.email}`.toLowerCase().includes(query.q.toLowerCase()))
          .sort((a, b) => String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()) || String(a.id).localeCompare(String(b.id)));
        return json({
          users: users.slice(query.page * 20, query.page * 20 + 20).map(userFromRecord),
          total: users.length, page: query.page,
        });
      }
      if (route === "admin/users" && req.method === "POST") {
        const data = profileSchema.safeExtend({
          email: credentials.shape.email,
          role: z.enum(["user", "broker"]).default("user"),
          isFictional: z.boolean().default(true),
          password: credentials.shape.password.optional(),
        }).strict().parse(await body(req));
        (await rateLimit(`create-account:${session.user.id}`, 50));
        const id = crypto.randomUUID();
        const avatarId = crypto.randomUUID();
        const created = (await connection.operation(async store => {
          (await requireOwnedImages([data.avatarUrl], session.user.id));
          if ((await store.get("users", { email: data.email }))) {
            throw new HttpError(409, "An account with this email already exists.");
          }
          await store.insert("users", { id, name: data.name, email: data.email,
            password: hashPassword(data.password ?? randomBytes(32).toString("base64url")),
            role: data.role, phone: data.phone, location: data.location, bio: data.bio,
            is_fictional: Number(data.isFictional), profile_details: JSON.stringify(profileDetailsSchema.parse(data)) });
          if (data.avatarUrl) {
            const details = profileDetailsSchema.parse(data);
            details.avatarUrl = await copyOwnedImage(data.avatarUrl.slice("/api/media/".length), session.user.id, id, avatarId);
            await store.update("users", { id }, { profile_details: JSON.stringify(details) });
          }
          (await audit(`create-account:${data.role}`, id));
          const row = await store.get("users", { id });
          if (!row) throw new Error("Created account is missing.");
          return userFromRecord(row);
        }));
        return json({ user: created }, 201);
      }
      if (route === "admin/impersonation" && req.method === "POST") {
        const { userId } = z.object({ userId: z.uuid() }).strict().parse(await body(req));
        const target = await connection.get("users", { id: userId });
        if (!target) throw new HttpError(404, "Account not found.");
        if (target.role !== "user" && target.role !== "broker") throw new HttpError(403, "Admin accounts cannot be impersonated.");
        (await impersonate(session, userId));
        return json({ ok: true });
      }
      throw new HttpError(404, "Endpoint not found.");
    }
    if (route === "profile" && req.method === "PATCH") {
      if (!user) throw new HttpError(401, "Please sign in.");
      const input = z.record(z.string(), z.unknown()).parse(await body(req));
      const data = profileSchema.strict().parse({ ...profileSchema.parse(user), ...input });
      (await connection.operation(async store => {
        (await requireOwnedImages([data.avatarUrl], user.id));
        await store.update("users", { id: user.id }, { name: data.name, phone: data.phone, location: data.location,
          bio: data.bio, profile_details: JSON.stringify(profileDetailsSchema.parse(data)) });
        (await audit("update-profile", user.id));
      }));
      return json({ user: await currentUser() });
    }
    if (route.startsWith("favorites/") && ["PUT", "DELETE"].includes(req.method)) {
      if (!user) throw new HttpError(401, "Sign in to save homes.");
      const id = path[1];
      const listing = (await publicListing(id));
      if (!listing && (req.method === "PUT" || !(await connection.get("property_listings", { id })))) {
        throw new HttpError(404, "This home is no longer available.");
      }
      if (req.method === "PUT") await connection.insert("favorites", { user_id: user.id, listing_id: id }, true);
      else await connection.remove("favorites", { user_id: user.id, listing_id: id });
      (await audit(req.method === "PUT" ? "save-home" : "unsave-home", id));
      return json({ ok: true });
    }
    if (route === "saved-searches" && req.method === "POST") {
      if (!user) throw new HttpError(401, "Sign in to save searches.");
      (await rateLimit(`search:${user.id}`, 30));
      const data = z.object({ name: z.string().trim().min(1).max(80), query: z.string().max(12000) }).parse(await body(req, 16000));
      const query = serializeFilters(parseFilters(new URLSearchParams(data.query), marketConfig().market));
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      await connection.insert("saved_searches", { id, user_id: user.id, name: data.name, query, created_at: createdAt });
      (await audit("save-search", id));
      return json({ search: { id, name: data.name, query, createdAt }, emailAlerts: false }, 201);
    }
    if (path[0] === "saved-searches" && path[1] && req.method === "DELETE") {
      if (!user) throw new HttpError(401, "Please sign in.");
      await connection.remove("saved_searches", { user_id: user.id, id: path[1] });
      (await audit("delete-search", path[1]));
      return json({ ok: true });
    }
    if (route === "inquiries" && req.method === "POST") {
      const data = inquiry.parse(await body(req));
      const listing = (await publicListing(data.listingId));
      if (!listing) throw new HttpError(404, "This home is no longer available.");
      if (listing.owner) throw new HttpError(400, "Use private messages to contact this property's owner.");
      const key = z.uuid().parse(req.headers.get("idempotency-key"));
      const hash = createHash("sha256").update(JSON.stringify(data)).digest("hex");
      const existing = await connection.get("leads", { idempotency_key: key });
      if (existing) {
        if (existing.payload_hash !== hash) throw new HttpError(409, "This request key has already been used with different details.");
        return json({ id: String(existing.id), delivery: "demo-only" }, 202);
      }
      (await rateLimit(`inquiry:${tokenHash(data.email.toLowerCase())}`, 10));
      const id = crypto.randomUUID();
      const acceptedId = await connection.operation(async store => {
        const inserted = await store.insert("leads", { id, listing_id: data.listingId, user_id: user?.id ?? null,
          name: data.name, email: data.email, phone: data.phone, message: data.message, kind: data.kind,
          tour_date: data.tourDate, created_at: new Date().toISOString(), idempotency_key: key, payload_hash: hash }, true);
        if (!inserted) {
          const retry = await store.get("leads", { idempotency_key: key });
          if (!retry || retry.payload_hash !== hash) throw new HttpError(409, "This request key has already been used with different details.");
          return String(retry.id);
        }
        await audit("submit-inquiry", id);
        return id;
      });
      return json({ id: acceptedId, delivery: "demo-only" }, 202);
    }
    if (route === "reports" && req.method === "POST") {
      const data = z.object({
        listingId: z.string(), reason: z.enum(["Inaccurate information", "Suspicious listing", "Discriminatory content", "Other"]),
        details: z.string().trim().min(5).max(1500),
      }).parse(await body(req));
      if (!(await publicListing(data.listingId))) throw new HttpError(404, "Listing not found.");
      if (!user) throw new HttpError(401, "Sign in to submit a listing report.");
      (await rateLimit(`report:${user.id}`, 10));
      const id = crypto.randomUUID();
      await connection.insert("reports", { id, listing_id: data.listingId, reason: data.reason, details: data.details, created_at: new Date().toISOString() });
      (await audit("submit-report", id));
      return json({ id, demo: true }, 201);
    }
    if (route === "workspace" && req.method === "GET") {
      if (!user || (user.role !== "broker" && user.role !== "admin")) throw new HttpError(403, "Broker access is required.");
      (await audit("read-leads", "demo-organization"));
      return json({
        leads: (await connection.all("leads", { order: [["created_at", "desc"]], limit: 200 }))
          .map(row => leadSchema.parse({ ...row, listingId: row.listing_id, tourDate: row.tour_date, createdAt: row.created_at })),
        reports: (await connection.all("reports", { order: [["created_at", "desc"]], limit: 100 }))
          .map(({ listing_id, created_at, ...row }) => ({ ...row, listingId: listing_id, createdAt: created_at })),
      });
    }
    if (path[0] === "workspace" && path[1] && req.method === "PATCH") {
      if (!user || (user.role !== "broker" && user.role !== "admin")) throw new HttpError(403, "Broker access is required.");
      const data = z.object({ status: z.enum(["new", "contacted", "closed"]) }).parse(await body(req));
      const result = await connection.update("leads", { id: path[1] }, { status: data.status });
      if (!result) throw new HttpError(404, "Inquiry not found.");
      (await audit(`lead-status:${data.status}`, path[1]));
      return json({ ok: true });
    }
    if (route === "account" && req.method === "DELETE") {
      if (!user) throw new HttpError(401, "Please sign in.");
      if (impersonating) throw new HttpError(409, "Account deletion is disabled during impersonation.");
      if (user.role !== "user") throw new HttpError(409, "Admin and broker account removal requires the server operator.");
      const data = z.object({ password: z.string().max(128) }).parse(await body(req));
      const row = await connection.get("users", { id: user.id });
      if (!row || !verifyPassword(data.password, String(row.password))) throw new HttpError(401, "Password is incorrect.");
      await connection.deleteUser(user.id);
      await deleteSession();
      return json({ ok: true });
    }
    throw new HttpError(404, "Endpoint not found.");
  } catch (error) {
    if (error instanceof ZodError) return json({ error: error.issues[0]?.message ?? "Invalid input." }, 400);
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    const requestId = crypto.randomUUID();
    console.error("API failure", { requestId, route, error: error instanceof Error ? error.message : "Unknown failure" });
    return json({ error: `Something went wrong. Please retry. Reference: ${requestId}` }, 500);
  }
}
export { handle as GET, handle as POST, handle as PUT, handle as DELETE, handle as PATCH };
