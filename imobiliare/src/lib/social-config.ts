import { createPrivateKey } from "node:crypto";
import { z } from "zod";
import { socialProviderNames, type SocialProvider } from "./social-types";

export type SocialProviderConfig = {
  name: SocialProvider; clientId: string; clientSecret: string; issuer: string; sessionProvider: string;
};
export type SocialConfig = { enabled: false } | {
  enabled: true; appUrl: string; providers: SocialProviderConfig[];
  apple?: { teamId: string; keyId: string; privateKey: string };
  facebookVersion: string;
  smtp: { host: string; port: number; user: string; password: string; from: string };
};
const globals = globalThis as typeof globalThis & { homeAtlasSocialConfig?: SocialConfig };
export function parseSocialConfig(env: Readonly<Record<string, string | undefined>>): SocialConfig {
  const names = (env.HOMEATLAS_SOCIAL_PROVIDERS || "").split(",").map(name => name.trim()).filter(Boolean);
  if (!names.length) return { enabled: false };
  if (new Set(names).size !== names.length) throw new Error("Duplicate HOMEATLAS_SOCIAL_PROVIDERS.");
  const selected = names.map(name => z.enum(socialProviderNames).parse(name));
  const app = new URL(env.HOMEATLAS_APP_URL || "");
  if ((app.protocol !== "https:" && !(app.protocol === "http:" && ["localhost", "127.0.0.1"].includes(app.hostname))) ||
    app.username || app.password || app.pathname !== "/" || app.search || app.hash) {
    throw new Error("Social authentication requires a trusted HOMEATLAS_APP_URL origin.");
  }
  if (selected.includes("apple") && (app.protocol !== "https:" || ["localhost", "127.0.0.1"].includes(app.hostname))) {
    throw new Error("Apple sign-in requires a public HTTPS HOMEATLAS_APP_URL.");
  }
  const required = (name: string) => z.string().trim().min(1).parse(env[name]);
  const providers = selected.map(name => {
    const prefix = `HOMEATLAS_${name.toUpperCase()}`;
    const clientId = required(`${prefix}_CLIENT_ID`);
    const issuer = name === "google" ? "https://accounts.google.com" :
      name === "apple" ? "https://appleid.apple.com" : "https://www.facebook.com";
    return {
      name, clientId, issuer, clientSecret: name === "apple" ? "" : required(`${prefix}_CLIENT_SECRET`),
      sessionProvider: `social:${name}:${clientId}`,
    };
  });
  let apple: Extract<SocialConfig, { enabled: true }>["apple"];
  if (selected.includes("apple")) {
    const privateKey = required("HOMEATLAS_APPLE_PRIVATE_KEY").replace(/\\n/g, "\n");
    if (!privateKey.startsWith("-----BEGIN PRIVATE KEY-----")) throw new Error("Apple requires a PKCS8 .p8 private key.");
    const key = createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
      throw new Error("HOMEATLAS_APPLE_PRIVATE_KEY must be a P-256 Apple signing key.");
    }
    apple = {
      teamId: z.string().regex(/^[A-Z0-9]{10}$/).parse(required("HOMEATLAS_APPLE_TEAM_ID")),
      keyId: z.string().regex(/^[A-Z0-9]{10}$/).parse(required("HOMEATLAS_APPLE_KEY_ID")), privateKey,
    };
  }
  const facebookVersion = selected.includes("facebook")
    ? z.string().regex(/^v\d{2,3}\.0$/).parse(required("HOMEATLAS_FACEBOOK_API_VERSION")) : "";
  const host = required("HOMEATLAS_SMTP_HOST");
  if (host.includes("/") || host.includes(":") || /\s/.test(host)) throw new Error("Invalid SMTP hostname.");
  const port = z.coerce.number().pipe(z.union([z.literal(465), z.literal(587)])).parse(env.HOMEATLAS_SMTP_PORT || "587");
  return {
    enabled: true, appUrl: app.origin, providers, apple, facebookVersion,
    smtp: {
      host, port, user: required("HOMEATLAS_SMTP_USER"),
      password: required("HOMEATLAS_SMTP_PASSWORD"),
      from: z.email().max(254).parse(required("HOMEATLAS_SMTP_FROM")),
    },
  };
}
export function socialConfig(): SocialConfig {
  return globals.homeAtlasSocialConfig ??= parseSocialConfig(process.env);
}
export function enabledSocialProvider(sessionProvider: string) {
  const config = socialConfig();
  return config.enabled ? config.providers.find(provider => provider.sessionProvider === sessionProvider) : undefined;
}
