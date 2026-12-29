import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import * as oidc from "openid-client";
import { z } from "zod";
import { authConfig, type AuthConfig } from "./auth-config";
import { createSession, currentSession, deleteSession, SESSION_COOKIE, tokenHash } from "./auth";
import { records } from "./persistence";
import { HttpError } from "./http";
import { externalStartSchema, returnToSchema } from "./auth-flow";
import { propertyIdSchema } from "./property-schema";
import { provisionExternalAccount } from "./external-account";
import { publicListing } from "./property-store";

export const ENTRA_COOKIE = "homeatlas_entra";
const cookiePath = "/api/auth/entra";
const lifetime = 10 * 60 * 1000;
const globals = globalThis as typeof globalThis & { homeAtlasEntraClient?: Promise<oidc.Configuration> };
type EntraConfig = Extract<AuthConfig, { provider: "entra" }>;

function configured(): EntraConfig {
  const config = authConfig();
  if (config.provider !== "entra") throw new HttpError(404, "Entra authentication is not enabled.");
  return config;
}
function client(config: EntraConfig) {
  if (globals.homeAtlasEntraClient) return globals.homeAtlasEntraClient;
  const pending = oidc.discovery(new URL(config.issuer), config.clientId,
    { client_secret: config.clientSecret, id_token_signed_response_alg: "RS256" }, oidc.ClientSecretPost(config.clientSecret),
    { execute: [oidc.enableNonRepudiationChecks], timeout: 15 }).catch(error => {
      if (globals.homeAtlasEntraClient === pending) delete globals.homeAtlasEntraClient;
      throw error;
    });
  globals.homeAtlasEntraClient = pending;
  return pending;
}
function cookieOptions(config: EntraConfig) {
  return { path: cookiePath, httpOnly: true, sameSite: "lax" as const, secure: new URL(config.appUrl).protocol === "https:" };
}
export const entraStartSchema = externalStartSchema;
const requestSchema = z.object({
  verifier: z.string().min(43), nonce: z.string().min(32), provider: z.string(),
  intent: z.enum(["login", "signup", "delete"]),
  returnTo: returnToSchema, favoriteId: propertyIdSchema.optional(), sessionToken: z.string().nullable(),
}).strict();

export async function startEntra(input: z.infer<typeof entraStartSchema>) {
  const config = configured();
  const session = await currentSession();
  if (session && session.actor.id !== session.user.id) {
    throw new HttpError(409, "Return to admin or sign out completely before signing in to another account.");
  }
  if (input.intent === "delete" && (!session || session.user.role !== "user")) {
    throw new HttpError(403, "Only a signed-in regular user can confirm account deletion.");
  }
  let remote: oidc.Configuration;
  try { remote = await client(config); }
  catch (error) {
    console.error("Entra discovery failed", { errorType: error instanceof Error ? error.name : "unknown" });
    throw new HttpError(503, "Entra sign-in is unavailable. Check the tenant setup or try again later.");
  }
  const state = oidc.randomState(), nonce = oidc.randomNonce(), verifier = oidc.randomPKCECodeVerifier();
  const url = oidc.buildAuthorizationUrl(remote, {
    response_type: "code", response_mode: "query", redirect_uri: config.redirectUri,
    scope: "openid profile email", prompt: input.intent === "signup" ? "create" : "login",
    state, nonce, code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
    ...(input.intent === "delete" ? { max_age: "0" } : {}),
  });
  const jar = await cookies();
  const sessionCookie = jar.get(SESSION_COOKIE)?.value;
  const connection = await records();
  if (connection.kind === "sql") await connection.remove("auth_requests", { expires: { lte: Date.now() } });
  const previous = jar.get(ENTRA_COOKIE)?.value;
  if (previous) await connection.remove("auth_requests", { id: tokenHash(previous) });
  await connection.insert("auth_requests", {
    id: tokenHash(state), expires: Date.now() + lifetime,
    payload: JSON.stringify({
      verifier, nonce, provider: config.sessionProvider, intent: input.intent, returnTo: input.returnTo,
      favoriteId: input.favoriteId, sessionToken: sessionCookie ? tokenHash(sessionCookie) : null,
    }),
  });
  jar.set(ENTRA_COOKIE, state, { ...cookieOptions(config), maxAge: lifetime / 1000 });
  return { url: url.href };
}

const identitySchema = z.object({
  iss: z.string(), sub: z.string().min(1).max(255),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  name: z.string().trim().min(1).optional(), email_verified: z.boolean().optional(),
});
function verifiedIdentity(claims: oidc.IDToken, config: EntraConfig) {
  const identity = identitySchema.safeParse(claims);
  if (!identity.success || identity.data.iss !== config.issuer || identity.data.email_verified === false) {
    throw new HttpError(403, "A verified email from the configured Entra email-account flow is required.");
  }
  // Entra's email-account signup flow verifies email by OTP; it normally omits email_verified.
  // This trust applies only to the configured, email-only user flow, not arbitrary federated email claims.
  return identity.data;
}
export async function provisionEntraUser(claims: oidc.IDToken, config: EntraConfig) {
  return provisionExternalAccount(verifiedIdentity(claims, config), "Entra");
}

function redirect(config: EntraConfig, destination: string) {
  const response = NextResponse.redirect(new URL(destination, config.appUrl), 303);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}
export async function finishEntra(req: NextRequest) {
  const config = configured();
  const jar = await cookies();
  const state = jar.get(ENTRA_COOKIE)?.value;
  jar.set(ENTRA_COOKIE, "", { ...cookieOptions(config), maxAge: 0 });
  let deleting = false, signedIn = false;
  try {
    const states = req.nextUrl.searchParams.getAll("state");
    if (!state || states.length !== 1 || tokenHash(states[0]) !== tokenHash(state)) {
      throw new HttpError(400, "Invalid sign-in state.");
    }
    const connection = await records();
    const row = await connection.operation(async store => {
      const row = await store.get("auth_requests", { id: tokenHash(state) });
      if (row) await store.remove("auth_requests", { id: row.id });
      return row;
    });
    if (!row || Number(row.expires) <= Date.now()) throw new HttpError(410, "Sign-in expired. Please start again.");
    const request = requestSchema.parse(JSON.parse(String(row.payload)));
    deleting = request.intent === "delete";
    const sessionToken = jar.get(SESSION_COOKIE)?.value;
    if (request.provider !== config.sessionProvider || request.sessionToken !== (sessionToken ? tokenHash(sessionToken) : null)) {
      throw new HttpError(400, "The active sign-in session changed.");
    }
    const session = await currentSession();
    if (session && session.actor.id !== session.user.id) throw new HttpError(400, "Return to admin before signing in.");
    const tokens = await oidc.authorizationCodeGrant(await client(config), new URL(`${config.redirectUri}${req.nextUrl.search}`), {
      expectedState: state, expectedNonce: request.nonce, pkceCodeVerifier: request.verifier, idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims) throw new HttpError(403, "An ID token is required.");
    if (deleting) {
      const identity = verifiedIdentity(claims, config);
      const user = session && await connection.get("users", { id: session.actor.id });
      const authTime = z.number().int().safeParse(claims.auth_time);
      if (!user || user.role !== "user" || user.email_verified !== 1 || user.external_issuer !== identity.iss ||
        user.external_subject !== identity.sub || user.email !== identity.email || !authTime.success ||
        authTime.data < Math.floor((Number(row.expires) - lifetime) / 1000) - 5 || authTime.data > Math.floor(Date.now() / 1000) + 5) {
        throw new HttpError(403, "Fresh authentication for the same account is required to delete it.");
      }
      await connection.deleteUser(String(user.id));
      await deleteSession();
      return redirect(config, "/");
    }
    const userId = await provisionEntraUser(claims, config);
    await createSession(userId);
    signedIn = true;
    if (request.favoriteId) {
      if (!await publicListing(request.favoriteId)) throw new HttpError(404, "The selected property is no longer available.");
      await connection.insert("favorites", { user_id: userId, listing_id: request.favoriteId }, true);
    }
    return redirect(config, request.returnTo);
  } catch (error) {
    const reason = deleting ? "delete" : signedIn ? "property" : error instanceof oidc.AuthorizationResponseError && error.error === "access_denied" ? "cancelled"
      : error instanceof HttpError ? error.status === 410 ? "expired" : error.status === 409 ? "conflict"
        : error.status === 403 ? "email" : error.status === 404 ? "property" : "invalid"
      : error instanceof oidc.ClientError || error instanceof z.ZodError || error instanceof SyntaxError ? "invalid" : "unavailable";
    console.warn("Entra sign-in did not complete", { reason, errorType: error instanceof Error ? error.name : "unknown" });
    return redirect(config, `/auth-error?reason=${reason}`);
  }
}
