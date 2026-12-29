import { defineConfig, devices } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const port = 3100;
process.env.HOMEATLAS_TEST_PASSWORD ??= randomBytes(24).toString("base64url");
process.env.HOMEATLAS_TEST_ADMIN_PASSWORD ??= randomBytes(24).toString("base64url");
process.env.HOMEATLAS_TEST_DB ??= `data/e2e-${Date.now()}.sqlite`;
process.env.HOMEATLAS_TEST_MEDIA_DIR ??= `${process.env.HOMEATLAS_TEST_DB}-media`;
mkdirSync(process.env.HOMEATLAS_TEST_MEDIA_DIR, { recursive: true });
cpSync(join(process.env.HOMEATLAS_MEDIA_DIR || "data/media", "samples"), join(process.env.HOMEATLAS_TEST_MEDIA_DIR, "samples"), { recursive: true });
export default defineConfig({
  testDir: "./tests/browser",
  testIgnore: process.env.HOMEATLAS_TEST_MARKET === "ro" ? /(?:marketplace|postings|roles|social-auth)\.spec\.ts/ : /romanian-market\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  timeout: 60000,
  expect: { timeout: 15000 },
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
    ...devices["Desktop Chrome"],
  },
  webServer: {
    command: `npm run dev -- --port ${port}`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    timeout: 120000,
    env: {
      HOMEATLAS_RUNTIME: "local",
      HOMEATLAS_MARKET: process.env.HOMEATLAS_TEST_MARKET || "us",
      HOMEATLAS_GEOLOCATION: process.env.HOMEATLAS_TEST_GEOLOCATION || "off",
      HOMEATLAS_AUTH_PROVIDER: "local",
      HOMEATLAS_SOCIAL_PROVIDERS: "",
      HOMEATLAS_STORAGE_PROVIDER: process.env.HOMEATLAS_TEST_PROVIDER || "sqlite",
      HOMEATLAS_DATABASE_URL: process.env.HOMEATLAS_TEST_DATABASE_URL || "",
      HOMEATLAS_DATABASE_POOL_SIZE: process.env.HOMEATLAS_TEST_POOL_SIZE || "5",
      HOMEATLAS_DATABASE_TRANSPORT: process.env.HOMEATLAS_TEST_PROVIDER ? "gcp-proxy" : "tls",
      HOMEATLAS_DATABASE_CA_FILE: "",
      HOMEATLAS_DB: process.env.HOMEATLAS_TEST_DB,
      HOMEATLAS_MEDIA_DIR: process.env.HOMEATLAS_TEST_MEDIA_DIR,
      HOMEATLAS_ADMIN_EMAIL: "admin@example.test",
      HOMEATLAS_ADMIN_PASSWORD: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD,
      HOMEATLAS_PARTNER_EMAIL: "partner@example.test",
      HOMEATLAS_PARTNER_PASSWORD: process.env.HOMEATLAS_TEST_PASSWORD,
    },
  },
});
