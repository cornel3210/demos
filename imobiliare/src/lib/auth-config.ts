import { z } from "zod";

export type AuthConfig = { provider: "local"; sessionProvider: "local" } | {
  provider: "entra"; issuer: string; clientId: string; clientSecret: string;
  appUrl: string; redirectUri: string; emailFlow: "email-password" | "email-otp"; sessionProvider: string;
};
const globals = globalThis as typeof globalThis & { homeAtlasAuthConfig?: AuthConfig };

export function parseAuthConfig(env: Readonly<Record<string, string | undefined>>): AuthConfig {
  const provider = env.HOMEATLAS_AUTH_PROVIDER || "local";
  if (provider === "local") return { provider, sessionProvider: "local" };
  if (provider !== "entra") throw new Error("HOMEATLAS_AUTH_PROVIDER must be local or entra.");
  const issuer = env.HOMEATLAS_ENTRA_ISSUER || "";
  const issuerUrl = new URL(issuer);
  if (issuerUrl.protocol !== "https:" || !/^[a-z0-9-]+\.ciamlogin\.com$/.test(issuerUrl.hostname) ||
    !/^\/[0-9a-f-]{36}\/v2\.0$/.test(issuerUrl.pathname) || issuerUrl.username || issuerUrl.password ||
    issuerUrl.port || issuerUrl.search || issuerUrl.hash || issuerUrl.href !== issuer) {
    throw new Error("HOMEATLAS_ENTRA_ISSUER must be the exact HTTPS external-tenant issuer from its OpenID discovery document.");
  }
  z.uuid().parse(issuerUrl.pathname.split("/")[1]);
  const clientId = z.uuid().parse(env.HOMEATLAS_ENTRA_CLIENT_ID);
  const clientSecret = z.string().min(1).parse(env.HOMEATLAS_ENTRA_CLIENT_SECRET);
  const app = new URL(env.HOMEATLAS_APP_URL || "");
  if ((app.protocol !== "https:" && !(app.protocol === "http:" && ["localhost", "127.0.0.1"].includes(app.hostname))) ||
    app.username || app.password || app.pathname !== "/" || app.search || app.hash) {
    throw new Error("HOMEATLAS_APP_URL must be an HTTPS origin (HTTP is allowed only for loopback development).");
  }
  const emailFlow = z.enum(["email-password", "email-otp"]).parse(env.HOMEATLAS_ENTRA_EMAIL_FLOW);
  return {
    provider, issuer, clientId, clientSecret, appUrl: app.origin,
    redirectUri: `${app.origin}/api/auth/entra/callback`, emailFlow,
    sessionProvider: `entra:${issuer}:${clientId}`,
  };
}
export function authConfig(): AuthConfig {
  return globals.homeAtlasAuthConfig ??= parseAuthConfig(process.env);
}
