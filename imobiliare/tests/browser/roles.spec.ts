import { test, expect, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { operatorDatabase } from "./operator";
import type { User } from "../../src/lib/types";

const origin = "http://127.0.0.1:3100";
const headers = { origin };
async function signInAsAdmin(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByLabel("Email address").fill("admin@example.test");
  await modal.getByLabel("Password", { exact: true }).fill(process.env.HOMEATLAS_TEST_ADMIN_PASSWORD!);
  await modal.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(modal).not.toBeVisible();
}

test("admin creates a fictional profile and impersonates it without a password", async ({ page, browser }, testInfo) => {
  await signInAsAdmin(page);
  const { user: admin } = await (await page.request.get("/api/me")).json();
  await page.request.put("/api/favorites/ha-02", { headers });
  await page.getByRole("link", { name: "Admin", exact: true }).click();
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByRole("button", { name: "Generate fake profile" }).click();
  const name = `Fictional Buyer ${randomUUID().slice(0, 8)}`;
  await modal.getByLabel("Full name").fill(name);
  const email = await modal.getByLabel("Email address").inputValue();
  expect(email).toMatch(/@example\.test$/);
  const createdResponse = page.waitForResponse(r => r.url().endsWith("/api/admin/users") && r.request().method() === "POST");
  await modal.getByRole("button", { name: "Create account", exact: true }).click();
  const result = await createdResponse;
  expect(result.status()).toBe(201);
  const { user: created }: { user: User } = await result.json();
  expect(created).toMatchObject({ name, email, role: "user", isFictional: true, location: "Austin, TX" });
  expect(created).not.toHaveProperty("password");
  await expect(modal).not.toBeVisible();
  await expect(page.locator(".admin-account-card").filter({ hasText: email })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("admin-desktop.png") });
  await page.getByRole("button", { name: `Impersonate ${name}`, exact: true }).click();
  const banner = page.getByRole("complementary", { name: "Active impersonation" });
  await expect(banner).toContainText(email);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("impersonation-mobile.png") });
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
  let me = await (await page.request.get("/api/me")).json();
  expect(me.user.id).toBe(created.id);
  expect(me.impersonator.id).toBe(admin.id);
  expect(me.favorites).not.toContain("ha-02");
  expect((await page.request.get("/api/admin/users")).status()).toBe(403);
  expect((await page.request.get("/api/workspace")).status()).toBe(403);
  expect((await page.request.post("/api/admin/impersonation", { headers, data: { userId: admin.id } })).status()).toBe(403);
  expect((await page.request.delete("/api/account", { headers, data: { password: "anything" } })).status()).toBe(409);
  expect((await page.request.post("/api/auth", { headers, data: { action: "login", email: admin.email, password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD } })).status()).toBe(409);
  await page.getByRole("link", { name: "Buy a home", exact: true }).click();
  await page.getByRole("button", { name: "Save 2408 Willow Creek Drive", exact: true }).click();
  await page.getByRole("link", { name: `Profile for ${name}`, exact: true }).click();
  await expect(page.getByLabel("About")).toHaveValue("Fictional profile for exploring the HomeAtlas demo.");
  await page.getByLabel("About").fill("Updated while viewed by an admin.");
  await page.getByRole("button", { name: "Save profile", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Profile updated.");
  await page.reload();
  await expect(banner).toContainText(name);
  me = await (await page.request.get("/api/me")).json();
  expect(me.user.bio).toBe("Updated while viewed by an admin.");
  expect(me.favorites).toContain("ha-01");

  const independent = await browser.newContext({ baseURL: origin });
  try {
    expect((await independent.request.post("/api/auth", { headers, data: { action: "login", email: admin.email, password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD } })).status()).toBe(200);
    const other = await (await independent.request.get("/api/me")).json();
    expect(other.user.id).toBe(admin.id);
    expect(other.impersonator).toBeNull();
    expect(other.favorites).toContain("ha-02");
    expect(other.favorites).not.toContain("ha-01");
  } finally { await independent.close(); }

  await page.getByRole("button", { name: "Return to admin", exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(banner).toHaveCount(0);
  me = await (await page.request.get("/api/me")).json();
  expect(me.user.id).toBe(admin.id);
  expect(me.impersonator).toBeNull();
  const card = page.locator(".admin-account-card").filter({ hasText: email });
  await expect(card).toContainText("Updated while viewed by an admin.");
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.screenshot({ path: testInfo.outputPath("admin-mobile.png") });

  const database = process.env.HOMEATLAS_TEST_DB;
  if (!database) throw new Error("Missing isolated test database path.");
  const connection = operatorDatabase();
  try {
    const events = await connection.prepare("SELECT actor,subject,action FROM audit WHERE subject = ?").all(created.id);
    for (const action of ["impersonation:start", "save-home", "update-profile", "impersonation:stop"]) {
      expect(events).toContainEqual({ actor: admin.id, subject: created.id, action });
    }
  } finally { await connection.close(); }
});

test("user and broker permissions cannot be upgraded through public APIs", async ({ request, browser }) => {
  expect((await request.get("/api/admin/users")).status()).toBe(403);
  expect((await request.post("/api/admin/users", { headers, data: {} })).status()).toBe(403);
  expect((await request.post("/api/admin/impersonation", { headers, data: { userId: randomUUID() } })).status()).toBe(403);
  expect((await request.delete("/api/admin/impersonation", { headers })).status()).toBe(403);
  const password = `Role-${randomUUID()}`;
  const email = `role-${randomUUID()}@example.test`;
  const signup = await request.post("/api/auth", { headers, data: { action: "signup", name: "Ordinary user", email, password, role: "admin" } });
  expect(signup.status()).toBe(200);
  expect((await signup.json()).user.role).toBe("user");
  expect((await request.get("/api/admin/users")).status()).toBe(403);
  expect((await request.get("/api/workspace")).status()).toBe(403);
  expect((await request.patch("/api/profile", { headers, data: { name: "Promoted user", role: "admin" } })).status()).toBe(400);
  expect((await request.post("/api/admin/users", { headers, data: {} })).status()).toBe(403);
  expect((await request.delete("/api/admin/impersonation", { headers })).status()).toBe(403);
  expect((await request.post("/api/admin/impersonation", { headers, data: { userId: randomUUID() } })).status()).toBe(403);

  const broker = await browser.newContext({ baseURL: origin });
  try {
    expect((await broker.request.post("/api/auth", { headers, data: { action: "login", email: "partner@example.test", password: process.env.HOMEATLAS_TEST_PASSWORD } })).status()).toBe(200);
    expect((await (await broker.request.get("/api/me")).json()).user.role).toBe("broker");
    expect((await broker.request.get("/api/workspace")).status()).toBe(200);
    expect((await broker.request.get("/api/admin/users")).status()).toBe(403);
    expect((await broker.request.post("/api/admin/users", { headers, data: {} })).status()).toBe(403);
    expect((await broker.request.post("/api/admin/impersonation", { headers, data: { userId: randomUUID() } })).status()).toBe(403);
    expect((await broker.request.delete("/api/admin/impersonation", { headers })).status()).toBe(403);
  } finally { await broker.close(); }
});

test("admin can impersonate brokers, but not admins, and logout removes impersonation", async ({ page }) => {
  await signInAsAdmin(page);
  const { user: admin } = await (await page.request.get("/api/me")).json();
  expect((await page.request.post("/api/admin/impersonation", { headers, data: { userId: admin.id } })).status()).toBe(403);
  expect((await page.request.post("/api/admin/impersonation", { headers, data: { userId: randomUUID() } })).status()).toBe(404);
  expect((await page.request.post("/api/admin/users", { headers, data: { name: "Invalid admin", email: "invalid@example.test", role: "admin" } })).status()).toBe(400);
  const email = `broker-${randomUUID()}@example.test`;
  const data = { name: "Fictional Broker", email, role: "broker", phone: "(202) 555-0110", location: "Austin, TX", bio: "Demo brokerage profile." };
  expect((await page.request.post("/api/admin/users", { headers: { origin: "https://other.example" }, data })).status()).toBe(403);
  const response = await page.request.post("/api/admin/users", { headers, data });
  expect(response.status()).toBe(201);
  const { user: broker } = await response.json();
  expect((await page.request.post("/api/admin/users", { headers, data: { ...data, email: email.toUpperCase() } })).status()).toBe(409);
  await page.getByRole("link", { name: "Admin", exact: true }).click();
  await page.getByRole("button", { name: `Impersonate ${broker.name}`, exact: true }).click();
  await expect(page.getByRole("complementary", { name: "Active impersonation" })).toContainText("broker");
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await expect(page.getByText("BROKER WORKSPACE", { exact: true })).toBeVisible();
  expect((await page.request.get("/api/workspace")).status()).toBe(200);
  expect((await page.request.get("/api/admin/users")).status()).toBe(403);
  await page.getByRole("button", { name: "Sign out completely", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  expect((await (await page.request.get("/api/me")).json()).user).toBeNull();
  expect((await page.request.delete("/api/admin/impersonation", { headers })).status()).toBe(403);

  await signInAsAdmin(page);
  expect((await page.request.post("/api/admin/impersonation", { headers, data: { userId: broker.id } })).status()).toBe(200);
  const cookie = (await page.context().cookies()).find(c => c.name === "homeatlas_session");
  const database = process.env.HOMEATLAS_TEST_DB;
  if (!cookie || !database) throw new Error("Missing test session or database.");
  const connection = operatorDatabase();
  try {
    await connection.prepare("UPDATE sessions SET expires = 0 WHERE token = ?")
      .run(createHash("sha256").update(cookie.value).digest("hex"));
  } finally { await connection.close(); }
  expect((await (await page.request.get("/api/me")).json()).user).toBeNull();
  expect((await page.request.delete("/api/admin/impersonation", { headers })).status()).toBe(403);
});
