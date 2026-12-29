import { test, expect } from "@playwright/test";

test("posting sign-in preserves the editor destination through social email verification", async ({ page }) => {
  let authenticated = false;
  await page.route("**/api/me", route => route.fulfill({ json: {
    user: authenticated ? { id: "22222222-2222-4222-8222-222222222222", name: "Listing owner", email: "owner@example.test", role: "user" } : null,
    favorites: [], searches: [], impersonator: null,
  } }));
  await page.route("**/api/auth/social/config", route => route.fulfill({ json: { providers: ["google"] } }));
  await page.route("**/api/auth/social/start", route => {
    expect(route.request().postDataJSON()).toEqual({ provider: "google", intent: "login", returnTo: "/post" });
    return route.fulfill({ json: { url: "/auth-verify" } });
  });
  await page.route("**/api/auth/social/pending", route => route.fulfill({ json: {
    provider: "google", email: "owner@example.test", sent: false, deleting: false,
  } }));
  await page.route("**/api/auth/social/send-code", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/api/auth/social/verify-code", route => {
    expect(route.request().postDataJSON()).toEqual({ code: "123456" });
    authenticated = true;
    return route.fulfill({ json: { destination: "/post" } });
  });
  await page.goto("/");
  await page.getByRole("link", { name: "Add a listing", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Continue with Google", exact: true }).click();
  await expect(page).toHaveURL(/\/auth-verify$/);
  await page.getByRole("button", { name: "Send verification code", exact: true }).click();
  await page.getByLabel("Six-digit code").fill("123456");
  await page.getByRole("button", { name: "Verify and continue", exact: true }).click();
  await expect(page).toHaveURL(/\/post$/);
  await expect(page.getByLabel("Street address")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("social buttons preserve the pending favorite and chosen signup intent beside local sign-in", async ({ page }) => {
  await page.route("**/api/auth/social/config", route => route.fulfill({ json: { providers: ["google", "apple", "facebook"] } }));
  let request: Record<string, unknown> | undefined;
  await page.route("**/api/auth/social/start", route => {
    request = route.request().postDataJSON();
    return route.fulfill({ json: { url: "/auth-verify" } });
  });
  await page.route("**/api/auth/social/pending", route => route.fulfill({ json: {
    provider: "apple", email: "relay@example.test", sent: false, deleting: false,
  } }));
  await page.goto("/?mode=buy");
  await page.getByRole("button", { name: "Save 2408 Willow Creek Drive", exact: true }).click();
  const modal = page.getByRole("dialog");
  await expect(modal.getByLabel("Password", { exact: true })).toBeVisible();
  for (const name of ["Google", "Apple", "Facebook"]) {
    await expect(modal.getByRole("button", { name: `Continue with ${name}`, exact: true })).toBeVisible();
  }
  await modal.getByRole("button", { name: "Create an account", exact: true }).click();
  await modal.getByRole("button", { name: "Continue with Apple", exact: true }).click();
  await expect(page).toHaveURL(/\/auth-verify$/);
  expect(request).toMatchObject({ provider: "apple", intent: "signup", favoriteId: "ha-01" });
  await expect(page.getByLabel("Email address")).toHaveValue("relay@example.test");
});

test("email verification displays delivery failures, accepts a retry and submits a six-digit code", async ({ page }) => {
  await page.route("**/api/auth/social/pending", route => route.fulfill({ json: {
    provider: "facebook", email: null, sent: false, deleting: false,
  } }));
  let attempts = 0;
  await page.route("**/api/auth/social/send-code", route => {
    expect(route.request().postDataJSON()).toEqual({ email: "verified@example.test" });
    attempts++;
    return route.fulfill(attempts === 1 ? { status: 503, json: { error: "Could not send your verification code." } } : { json: { ok: true } });
  });
  await page.route("**/api/auth/social/verify-code", route => {
    expect(route.request().postDataJSON()).toEqual({ code: "123456" });
    return route.fulfill({ json: { destination: "/" } });
  });
  await page.goto("/auth-verify");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("Email address").fill("verified@example.test");
  await page.getByRole("button", { name: "Send verification code", exact: true }).click();
  await expect(page.locator(".form-error[role=alert]")).toContainText("Could not send");
  await expect(page.getByLabel("Six-digit code")).toHaveCount(0);
  await page.getByRole("button", { name: "Send verification code", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Code sent" })).toBeVisible();
  await page.getByLabel("Six-digit code").fill("123456");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole("button", { name: "Verify and continue", exact: true }).click();
  await expect(page).toHaveURL("http://127.0.0.1:3100/");
});

test("deletion uses the current social session rather than the primary local auth setting", async ({ page }) => {
  await page.route("**/api/me", route => route.fulfill({ json: {
    user: { id: "11111111-1111-4111-8111-111111111111", name: "Social member", email: "social@example.test", role: "user" },
    favorites: [], searches: [], impersonator: null,
  } }));
  await page.route("**/api/auth/social/session", route => route.fulfill({ json: { provider: "google" } }));
  await page.route("**/api/auth/social/start", route => {
    expect(route.request().postDataJSON()).toEqual({ provider: "google", intent: "delete", confirmed: true });
    return route.fulfill({ json: { url: "/auth-verify" } });
  });
  await page.route("**/api/auth/social/pending", route => route.fulfill({ json: {
    provider: "google", email: "social@example.test", sent: false, deleting: true,
  } }));
  await page.goto("/saved");
  await page.getByRole("button", { name: "Delete account", exact: true }).click();
  const modal = page.getByRole("dialog");
  await expect(modal).toContainText("fresh code");
  await expect(modal.getByLabel("Confirm your password")).toHaveCount(0);
  await modal.getByLabel("I confirm permanent deletion of my HomeAtlas account and data.").check();
  await modal.getByRole("button", { name: "Continue to deletion confirmation", exact: true }).click();
  await expect(page).toHaveURL(/\/auth-verify$/);
  await expect(page.getByRole("heading", { name: "Confirm account deletion." })).toBeVisible();
});
