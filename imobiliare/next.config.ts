import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_SERVER } from "next/constants";
import { authConfig } from "./src/lib/auth-config";
import { runtimeConfig } from "./src/lib/runtime-config";
import { socialConfig } from "./src/lib/social-config";
import { marketConfig } from "./src/lib/market-config";

const config: NextConfig = {
  output: "standalone",
  outputFileTracingExcludes: { "/*": ["./data/**/*"] },
  serverExternalPackages: ["node:sqlite", "@azure/identity", "@azure/storage-blob", "nodemailer", "playwright", "playwright-core"],
  images: {
    remotePatterns: [{ protocol: "https", hostname: "images.unsplash.com" }],
  },
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(self)" },
      ],
    }];
  },
};
export default function startupConfig(phase: string): NextConfig {
  if (phase === PHASE_PRODUCTION_SERVER || phase === PHASE_DEVELOPMENT_SERVER) {
    authConfig();
    socialConfig();
    runtimeConfig();
    marketConfig();
  }
  return config;
}
