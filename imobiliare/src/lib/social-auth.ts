import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import * as oidc from "openid-client";
import { importPKCS8, SignJWT } from "jose";
import { z } from "zod";
import { socialConfig, type SocialConfig, type SocialProviderConfig, enabledSocialProvider } from "./social-config";
import { socialProviderNames, type SocialProvider } from "./social-types";
import { externalStartSchema, returnToSchema } from "./auth-flow";
import { createSession, currentSession, deleteSession, SESSION_COOKIE, tokenHash } from "./auth";
import { records } from "./persistence";
import { provisionExternalAccount } from "./external-account";
import { HttpError, boundedBody } from "./http";
import { publicListing } from "./property-store";
import { propertyIdSchema } from "./property-schema";
import { sendVerificationEmail } from "./verification-email";
import { rateLimit } from "./auth-rate-limit";

export const SOCIAL_COOKIE = "homeatlas_social";
const cookiePath = "/api/auth/social";
const lifetime = 10 * 60 * 1000;
type EnabledConfig = Extract<SocialConfig, { enabled: true }>;
const names = z.enum(socialProviderNames);
export const socialStartSchema = externalStartSchema.safeExtend({ provider: names });
const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));
const identitySchema = z.object({
  iss: z.string(), sub: z.string().min(1).max(255), email: emailSchema.nullable(),
  name: z.string().trim().min(1).max(255).optional(), verified: z.boolean(),
}).strict();
type SocialIdentity = z.infer<typeof identitySchema>;
const common = {
  provider: z.string(), intent: z.enum(["login", "signup", "delete"]),
  returnTo: returnToSchema, favoriteId: propertyIdSchema.optional(), sessionToken: z.string().nullable(),
};
const authorizationSchema = z.object({
  kind: z.literal("social-authorization"), ...common, nonce: z.string(), verifier: z.string(),
  callbackCode: z.string().max(4096).optional(), callbackError: z.string().max(100).optional(),
}).strict();
const pendingSchema = z.object({
  kind: z.literal("social-email"), ...common, identity: identitySchema,
  email: emailSchema.nullable(), codeHash: z.string().nullable(), attempts: z.number().int().min(0),
  sends: z.number().int().min(0), sentAt: z.number().int().nonnegative(),
}).strict();
type Pending = z.infer<typeof pendingSchema>;
type Flow = z.infer<typeof authorizationSchema> | Pending;
const globals = globalThis as typeof globalThis & { homeAtlasSocialClients?: Map<string, oidc.Configuration> };

function configured(name: SocialProvider) {
  const config = socialConfig();
  const provider = config.enabled && config.providers.find(item => item.name === name);
  if (!config.enabled || !provider) throw new HttpError(404, "This social sign-in provider is not enabled.");
  return { config, provider };
}
function redirectUri(config: EnabledConfig, name: SocialProvider) {
  return `${config.appUrl}/api/auth/social/${name}/callback`;
}
async function client(config: EnabledConfig, provider: SocialProviderConfig) {
  // Apple secrets are short-lived ES256 JWTs signed with the developer's P-256 key.
  let secret = provider.clientSecret;
  if (provider.name === "apple") {
    if (!config.apple) throw new Error("Apple signing configuration is missing.");
    secret = await new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: config.apple.keyId })
      .setIssuer(config.apple.teamId).setSubject(provider.clientId).setAudience(provider.issuer)
      .setIssuedAt().setExpirationTime("5m").sign(await importPKCS8(config.apple.privateKey, "ES256"));
  }
  const clients = globals.homeAtlasSocialClients ??= new Map();
  const cached = clients.get(provider.sessionProvider);
  if (cached && provider.name !== "apple") return cached;
  const google = provider.name === "google";
  const remote = new oidc.Configuration({
    issuer: provider.issuer,
    authorization_endpoint: google ? "https://accounts.google.com/o/oauth2/v2/auth" : "https://appleid.apple.com/auth/authorize",
    token_endpoint: google ? "https://oauth2.googleapis.com/token" : "https://appleid.apple.com/auth/token",
    jwks_uri: google ? "https://www.googleapis.com/oauth2/v3/certs" : "https://appleid.apple.com/auth/keys",
  }, provider.clientId, { client_secret: secret, id_token_signed_response_alg: "RS256" }, oidc.ClientSecretPost(secret));
  oidc.enableNonRepudiationChecks(remote);
  remote.timeout = 15;
  if (google) clients.set(provider.sessionProvider, remote);
  return remote;
}
function cookieOptions(config: EnabledConfig, apple = false) {
  return { path: cookiePath, httpOnly: true, sameSite: apple ? "none" as const : "lax" as const,
    secure: new URL(config.appUrl).protocol === "https:", maxAge: lifetime / 1000 };
}
function redirect(config: EnabledConfig, destination: string) {
  const response = NextResponse.redirect(new URL(destination, config.appUrl), 303);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}
function failure(config: EnabledConfig, error: unknown, deleting = false) {
  const reason = deleting ? "delete" : error instanceof HttpError ? error.status === 409 ? "conflict" :
    error.status === 410 ? "expired" : error.status === 503 ? "unavailable" : "invalid" : "invalid";
  console.warn("Social sign-in did not complete", { reason, errorType: error instanceof Error ? error.name : "unknown" });
  return redirect(config, `/auth-error?reason=${reason}`);
}
async function sessionBinding(flow: Flow) {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (flow.sessionToken !== (token ? tokenHash(token) : null) || !enabledSocialProvider(flow.provider)) {
    throw new HttpError(400, "The active sign-in session changed.");
  }
  const session = await currentSession();
  if (session && session.actor.id !== session.user.id) throw new HttpError(409, "Return to admin before signing in.");
  return session;
}
export async function startSocial(input: z.infer<typeof socialStartSchema>) {
  const { config, provider } = configured(input.provider);
  const session = await currentSession();
  if (session && session.actor.id !== session.user.id) throw new HttpError(409, "Return to admin before signing in.");
  if (input.intent === "delete") {
    const row = session && await (await records()).get("sessions", { token: session.token });
    if (!session || session.user.role !== "user" || row?.auth_provider !== provider.sessionProvider) {
      throw new HttpError(403, "Confirm deletion using this account's sign-in provider.");
    }
  }
  const state = oidc.randomState(), nonce = oidc.randomNonce(), verifier = oidc.randomPKCECodeVerifier();
  let url: URL;
  if (provider.name === "facebook") {
    url = new URL(`https://www.facebook.com/${config.facebookVersion}/dialog/oauth`);
    url.search = new URLSearchParams({
      client_id: provider.clientId, redirect_uri: redirectUri(config, provider.name),
      state, response_type: "code", scope: "email,public_profile",
    }).toString();
  } else {
    const google = provider.name === "google";
    url = oidc.buildAuthorizationUrl(await client(config, provider), {
      response_type: "code", response_mode: google ? "query" : "form_post",
      redirect_uri: redirectUri(config, provider.name), scope: google ? "openid profile email" : "email",
      state, nonce,
      ...(google ? { prompt: "select_account", code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256" } : {}),
    });
  }
  const store = await records();
  const jar = await cookies();
  if (store.kind === "sql") await store.remove("auth_requests", { expires: { lte: Date.now() } });
  const previous = jar.get(SOCIAL_COOKIE)?.value;
  if (previous) await store.remove("auth_requests", { id: tokenHash(previous) });
  const token = jar.get(SESSION_COOKIE)?.value;
  await store.insert("auth_requests", {
    id: tokenHash(state), expires: Date.now() + lifetime,
    payload: JSON.stringify({
      kind: "social-authorization", provider: provider.sessionProvider, nonce, verifier,
      intent: input.intent, returnTo: input.returnTo, favoriteId: input.favoriteId,
      sessionToken: token ? tokenHash(token) : null,
    }),
  });
  jar.set(SOCIAL_COOKIE, state, cookieOptions(config, provider.name === "apple"));
  return { url: url.href };
}
async function providerJson(url: URL, init: RequestInit = {}) {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15000), cache: "no-store" });
  if (!response.ok) throw new HttpError(503, "The social sign-in provider is unavailable.");
  // Provider response bodies are never reflected in error messages or logs.
  return response.json() as Promise<unknown>;
}
async function facebookIdentity(config: EnabledConfig, provider: SocialProviderConfig, code: string): Promise<SocialIdentity> {
  const token = z.object({ access_token: z.string().min(1) }).parse(await providerJson(
    new URL(`https://graph.facebook.com/${config.facebookVersion}/oauth/access_token`), {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: provider.clientId, client_secret: provider.clientSecret,
        redirect_uri: redirectUri(config, provider.name), code }),
    }));
  const debugUrl = new URL(`https://graph.facebook.com/${config.facebookVersion}/debug_token`);
  debugUrl.searchParams.set("input_token", token.access_token);
  const debug = z.object({ data: z.object({
    app_id: z.string(), user_id: z.string(), is_valid: z.literal(true), expires_at: z.number(),
  }) }).parse(await providerJson(debugUrl, { headers: { authorization: `Bearer ${provider.clientId}|${provider.clientSecret}` } }));
  if (debug.data.app_id !== provider.clientId || debug.data.expires_at <= Date.now() / 1000) {
    throw new HttpError(403, "The Facebook token is not valid for this application.");
  }
  const me = new URL(`https://graph.facebook.com/${config.facebookVersion}/me`);
  me.searchParams.set("fields", "id,name,email");
  me.searchParams.set("appsecret_proof", createHmac("sha256", provider.clientSecret).update(token.access_token).digest("hex"));
  const profile = z.object({ id: z.string().min(1), name: z.string().optional(), email: emailSchema.optional() })
    .parse(await providerJson(me, { headers: { authorization: `Bearer ${token.access_token}` } }));
  if (profile.id !== debug.data.user_id) throw new HttpError(403, "The Facebook identity did not match.");
  return identitySchema.parse({ iss: provider.issuer, sub: profile.id, email: profile.email ?? null, name: profile.name, verified: false });
}
async function codeIdentity(config: EnabledConfig, provider: SocialProviderConfig, flow: z.infer<typeof authorizationSchema>, params: URLSearchParams) {
  if (provider.name === "facebook") {
    if (params.has("error") || params.getAll("code").length !== 1) throw new HttpError(400, "Social sign-in was cancelled or invalid.");
    return facebookIdentity(config, provider, z.string().min(1).max(4096).parse(params.get("code")));
  }
  const tokens = await oidc.authorizationCodeGrant(await client(config, provider),
    new URL(`${redirectUri(config, provider.name)}?${params}`), {
      expectedState: params.get("state")!, expectedNonce: flow.nonce, idTokenExpected: true,
      ...(provider.name === "google" ? { pkceCodeVerifier: flow.verifier } : {}),
    });
  const claims = tokens.claims();
  if (!claims) throw new HttpError(403, "An ID token is required.");
  return identitySchema.parse({
    iss: claims.iss, sub: claims.sub, email: claims.email === "" ? null : claims.email ?? null, name: claims.name,
    verified: claims.email_verified === true || claims.email_verified === "true",
  });
}

// Apple posts cross-site: bridge to a same-site GET before checking the Lax application session cookie.
export async function appleCallbackPost(req: NextRequest) {
  const { config, provider } = configured("apple");
  try {
    if (req.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
      throw new HttpError(400, "Expected Apple's form callback.");
    }
    const params = new URLSearchParams((await boundedBody(req, 12000)).toString("utf8"));
    const state = (await cookies()).get(SOCIAL_COOKIE)?.value;
    if (!state || params.getAll("state").length !== 1 || params.get("state") !== state) throw new HttpError(400, "Invalid sign-in state.");
    const code = params.get("code"), error = params.get("error");
    if (params.getAll("code").length > 1 || params.getAll("error").length > 1 || (!code && !error) || (code && error)) {
      throw new HttpError(400, "Invalid Apple callback.");
    }
    await (await records()).operation(async store => {
      const row = await store.get("auth_requests", { id: tokenHash(state) });
      if (!row || Number(row.expires) <= Date.now()) throw new HttpError(410, "Sign-in expired.");
      const flow = authorizationSchema.parse(JSON.parse(String(row.payload)));
      if (flow.provider !== provider.sessionProvider || flow.callbackCode || flow.callbackError) throw new HttpError(400, "Invalid Apple callback.");
      await store.update("auth_requests", { id: row.id }, {
        payload: JSON.stringify(authorizationSchema.parse({ ...flow, callbackCode: code ?? undefined, callbackError: error ?? undefined })),
      });
    });
    return redirect(config, `/api/auth/social/apple/callback?state=${encodeURIComponent(state)}`);
  } catch (error) { return failure(config, error); }
}
async function complete(config: EnabledConfig, provider: SocialProviderConfig, flow: Flow, identity: SocialIdentity, email: string) {
  if (identity.iss !== provider.issuer) throw new HttpError(403, "The social identity issuer did not match.");
  const session = await sessionBinding(flow);
  const store = await records();
  if (flow.intent === "delete") {
    const user = session && await store.get("users", { id: session.actor.id });
    if (!user || user.role !== "user" || user.external_issuer !== identity.iss || user.external_subject !== identity.sub ||
      user.email !== email || user.email_verified !== 1) throw new HttpError(403, "Confirm deletion for the same account.");
    await store.deleteUser(String(user.id));
    await deleteSession();
    return { destination: "/" };
  }
  const userId = await provisionExternalAccount({ ...identity, email });
  await createSession(userId, provider.sessionProvider);
  if (flow.favoriteId) {
    try {
      if (!await publicListing(flow.favoriteId)) throw new HttpError(404, "Property not found.");
      await store.insert("favorites", { user_id: userId, listing_id: flow.favoriteId }, true);
    } catch (error) {
      console.error("Post-login favorite save failed", { errorType: error instanceof Error ? error.name : "unknown" });
      return { destination: "/auth-error?reason=property" };
    }
  }
  return { destination: flow.returnTo };
}
export async function finishSocial(req: NextRequest, name: SocialProvider) {
  const { config, provider } = configured(name);
  const jar = await cookies();
  const state = jar.get(SOCIAL_COOKIE)?.value;
  let deleting = false;
  try {
    const params = req.nextUrl.searchParams;
    if (!state || params.getAll("state").length !== 1 || params.get("state") !== state) throw new HttpError(400, "Invalid sign-in state.");
    const store = await records();
    const row = await store.operation(async connection => {
      const row = await connection.get("auth_requests", { id: tokenHash(state) });
      if (row) await connection.remove("auth_requests", { id: row.id });
      return row;
    });
    jar.set(SOCIAL_COOKIE, "", { ...cookieOptions(config), maxAge: 0 });
    if (!row || Number(row.expires) <= Date.now()) throw new HttpError(410, "Sign-in expired.");
    const flow = authorizationSchema.parse(JSON.parse(String(row.payload)));
    deleting = flow.intent === "delete";
    if (flow.provider !== provider.sessionProvider) throw new HttpError(400, "The provider changed.");
    await sessionBinding(flow);
    let actual = params;
    if (name === "apple") {
      if (!flow.callbackCode && !flow.callbackError) throw new HttpError(400, "Apple must return a form callback.");
      actual = new URLSearchParams({ state, ...(flow.callbackCode ? { code: flow.callbackCode } : { error: flow.callbackError! }) });
    }
    const identity = await codeIdentity(config, provider, flow, actual);
    if (identity.iss !== provider.issuer) throw new HttpError(403, "The provider issuer changed.");
    const existing = await store.get("users", { external_issuer: identity.iss, external_subject: identity.sub });
    if (existing && identity.email && identity.email !== existing.email) throw new HttpError(409, "Your provider email changed. Contact the operator.");
    if (!deleting && identity.verified && identity.email) {
      const result = await complete(config, provider, flow, identity, identity.email);
      return redirect(config, result.destination);
    }
    if (deleting) {
      const session = await currentSession();
      if (!existing || existing.id !== session?.actor.id || existing.role !== "user") throw new HttpError(403, "Confirm the same account.");
    }
    const pending: Pending = pendingSchema.parse({
      kind: "social-email", provider: flow.provider, intent: flow.intent, returnTo: flow.returnTo,
      favoriteId: flow.favoriteId, sessionToken: flow.sessionToken,
      identity, email: existing?.email ?? identity.email,
      codeHash: null, attempts: 0, sends: 0, sentAt: 0,
    });
    const pendingToken = randomBytes(32).toString("hex");
    await store.insert("auth_requests", { id: tokenHash(pendingToken), expires: Date.now() + lifetime, payload: JSON.stringify(pending) });
    jar.set(SOCIAL_COOKIE, pendingToken, cookieOptions(config));
    return redirect(config, "/auth-verify");
  } catch (error) { return failure(config, error, deleting); }
}
async function pendingRequest() {
  const token = (await cookies()).get(SOCIAL_COOKIE)?.value;
  if (!token) throw new HttpError(410, "Verification expired. Start sign-in again.");
  const row = await (await records()).get("auth_requests", { id: tokenHash(token) });
  if (!row || Number(row.expires) <= Date.now()) throw new HttpError(410, "Verification expired. Start sign-in again.");
  const flow = pendingSchema.parse(JSON.parse(String(row.payload)));
  await sessionBinding(flow);
  const provider = enabledSocialProvider(flow.provider);
  if (!provider) throw new HttpError(410, "This provider was disabled.");
  const { config } = configured(provider.name);
  return { row, flow, provider, config, token };
}
export async function socialPendingStatus() {
  const { flow, provider } = await pendingRequest();
  return { provider: provider.name, email: flow.email, sent: !!flow.codeHash, deleting: flow.intent === "delete" };
}
export const sendCodeSchema = z.object({ email: emailSchema }).strict();
export async function sendSocialCode(email: string) {
  const { row, flow, token } = await pendingRequest();
  if (flow.email && flow.email !== email) throw new HttpError(400, "Use the email associated with this sign-in.");
  await rateLimit(`social-email:${tokenHash(email)}`, 5, 3600000);
  const code = randomInt(0, 1000000).toString().padStart(6, "0");
  const store = await records();
  const codeHash = tokenHash(`${token}:${code}`);
  const sentAt = Date.now();
  await store.operation(async connection => {
    const current = await connection.get("auth_requests", { id: row.id });
    if (!current || Number(current.expires) <= Date.now()) throw new HttpError(410, "Verification expired.");
    const pending = pendingSchema.parse(JSON.parse(String(current.payload)));
    if (pending.email && pending.email !== email) throw new HttpError(400, "Use the email associated with this sign-in.");
    if (pending.sends >= 3 || (pending.sentAt && Date.now() - pending.sentAt < 60000)) {
      throw new HttpError(429, "Wait a minute before requesting another code. Maximum three codes per sign-in.");
    }
    await connection.update("auth_requests", { id: row.id }, {
      payload: JSON.stringify({ ...pending, email, codeHash: null, sends: pending.sends + 1, sentAt }),
    });
  });
  await sendVerificationEmail(email, code, flow.intent === "delete");
  await store.operation(async connection => {
    const current = await connection.get("auth_requests", { id: row.id });
    if (!current || Number(current.expires) <= Date.now()) throw new HttpError(410, "Verification expired.");
    const pending = pendingSchema.parse(JSON.parse(String(current.payload)));
    if (pending.sentAt !== sentAt) throw new HttpError(409, "A newer verification code was requested.");
    await connection.update("auth_requests", { id: row.id }, { payload: JSON.stringify({ ...pending, codeHash }) });
  });
  return { ok: true };
}
export const verifyCodeSchema = z.object({ code: z.string().regex(/^\d{6}$/, "Enter the six-digit code.") }).strict();
export async function verifySocialCode(code: string) {
  const { row, flow, provider, config, token } = await pendingRequest();
  const accepted = await (await records()).operation(async connection => {
    const current = await connection.get("auth_requests", { id: row.id });
    if (!current || Number(current.expires) <= Date.now()) throw new HttpError(410, "Verification expired.");
    const pending = pendingSchema.parse(JSON.parse(String(current.payload)));
    if (pending.attempts >= 5) return false;
    const valid = !!pending.codeHash && timingSafeEqual(Buffer.from(pending.codeHash), Buffer.from(tokenHash(`${token}:${code}`)));
    if (valid) await connection.remove("auth_requests", { id: row.id });
    else await connection.update("auth_requests", { id: row.id }, { payload: JSON.stringify({ ...pending, attempts: pending.attempts + 1 }) });
    return valid ? pending : false;
  });
  if (!accepted || !accepted.email) throw new HttpError(400, "Invalid or exhausted verification code. Start sign-in again after five attempts.");
  (await cookies()).set(SOCIAL_COOKIE, "", { ...cookieOptions(config), maxAge: 0 });
  return complete(config, provider, flow, accepted.identity, accepted.email);
}
export async function socialSessionProvider() {
  const session = await currentSession();
  const row = session && await (await records()).get("sessions", { token: session.token });
  const provider = row?.auth_provider ? enabledSocialProvider(String(row.auth_provider)) : undefined;
  return { provider: provider?.name ?? null };
}
