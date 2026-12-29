import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { romanianListings } from "../../src/lib/listings";

const headers = { origin: "http://127.0.0.1:3100" };
async function english(page: Page) {
  await page.locator(".language-switch select").selectOption("en");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
}
async function account(page: Page) {
  const credentials = { name: "Romanian Market Owner", email: `${randomUUID()}@example.test`, password: `Test-${randomUUID()}` };
  expect((await page.request.post("/api/auth", { headers, data: { action: "signup", ...credentials } })).status()).toBe(200);
  return credentials;
}
async function basics(page: Page, land: boolean) {
  await page.getByRole("combobox", { name: "Home type", exact: true }).selectOption(land ? "Land" : "Condo");
  await page.locator('[name="price"]').fill("125000");
  await page.getByLabel("Street address").fill(`Strada Testului ${randomUUID().slice(0, 8)}`);
  await page.getByLabel("Locality / county").fill("București");
  await page.getByLabel("Postal code").fill("032451");
  await page.getByLabel("Neighborhood", { exact: true }).fill("Titan");
  await page.getByLabel("Description", { exact: true }).fill("User-written Romanian-market property description remains unchanged.");
  await page.getByLabel("Latitude", { exact: true }).fill("44.421");
  await page.getByLabel("Longitude", { exact: true }).fill("26.165");
  const image = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 600; canvas.height = 400;
    canvas.getContext("2d")!.fillRect(0, 0, 600, 400);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  await page.locator('input[type="file"]').setInputFiles({ name: "plot.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") });
  await expect(page.locator(".photo-picker img")).toHaveCount(1);
  await page.locator('[name="confirmed"]').check();
}

test("Romanian discovery, diacritics, land previews and persistent language selection", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "ro");
  await expect(page.getByRole("link", { name: "Adaugă un anunț", exact: true })).toBeVisible();
  await expect(page.locator(".property-card")).toHaveCount(12);
  await expect(page.locator(".property-card").first()).toContainText("125.000 €");
  await expect(page.locator(".property-card").first()).toContainText("171 m²");
  await expect(page.locator(".property-type").filter({ hasText: /^Teren$/ })).toHaveCount(3);
  await english(page);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page).toHaveTitle(/Atlas Imobiliar/);
  expect((await page.context().cookies()).find(c => c.name === "homeatlas_language")?.value).toBe("en");
  await page.getByRole("textbox", { name: "City, neighborhood, ZIP or address" }).fill("Mogosoaia");
  await page.getByRole("button", { name: "Search homes", exact: true }).click();
  await expect(page.locator(".property-card")).toHaveCount(1);
  await expect(page.locator(".property-card")).toContainText("Mogoșoaia");
  await page.goto("/?mode=buy&q=&beds=3");
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByRole("button", { name: "Land", exact: true }).click();
  await expect(modal.getByRole("combobox", { name: "Rooms", exact: true })).toBeDisabled();
  await modal.getByRole("button", { name: "Show homes", exact: true }).click();
  await expect(page.locator(".property-card")).toHaveCount(3);
  const land = romanianListings[2];
  const marker = page.getByRole("button", { name: `${land.address}, 78,000 €`, exact: true });
  await marker.hover();
  const preview = page.getByRole("article", { name: `Preview of ${land.address}`, exact: true });
  await expect(preview).toContainText("Land · 650 m²");
  await expect.poll(() => preview.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await preview.getByRole("link").click();
  await expect(page).toHaveURL(/\/homes\/ha-103$/);
  await expect(page.locator(".detail-facts")).toContainText("650 m²");
  await expect(page.locator(".detail-facts")).not.toContainText("Bedrooms");
  await expect(page.locator(".facts-table")).toContainText("Planning designation");
  await page.locator(".language-switch select").selectOption("ro");
  await expect(page.locator(".detail-gallery img").first()).toHaveAttribute("alt", /teren/i);
  await expect(page.locator(".gallery-tile").first()).toHaveAccessibleName(/^Deschide/);
  await expect(page.locator(".detail-source")).not.toContainText("Unsplash");
  await page.locator(".gallery-tile").first().click();
  await expect(page.locator(".lightbox-image img")).toHaveAttribute("alt", /teren/i);
  await expect(page.getByRole("dialog")).not.toContainText("Unsplash");
  await page.getByRole("dialog").getByRole("button", { name: "Închide dialogul", exact: true }).click();
  await english(page);
  await page.goto("/about");
  await expect(page.getByRole("main")).toContainText("Bucharest and Ilfov");
  await expect(page.getByRole("main")).not.toContainText("Austin");
  await page.goto("/saved");
  await expect(page.getByRole("main")).toContainText("Or explore Bucharest and Ilfov properties");
  await page.locator(".language-switch select").selectOption("ro");
  await expect(page.locator("html")).toHaveAttribute("lang", "ro");
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByRole("link", { name: "Adaugă un anunț", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

test("Romanian admin generates local fictional profiles rather than Austin profiles", async ({ page }) => {
  expect((await page.request.post("/api/auth", { headers, data: {
    action: "login", email: "admin@example.test", password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD,
  } })).status()).toBe(200);
  await page.goto("/admin");
  await english(page);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByRole("button", { name: "Generate fake profile", exact: true }).click();
  await expect(modal.getByLabel("Location", { exact: true })).toHaveValue("București");
  await expect(modal.getByLabel("Languages spoken", { exact: true })).toHaveValue("Română");
  await expect(modal.getByRole("textbox", { name: "About", exact: true })).toHaveValue(/Atlas Imobiliar/);
  await expect(modal.getByLabel("Headline", { exact: true })).not.toHaveValue(/Austin/);
  await expect(modal.getByLabel("Phone", { exact: true })).toHaveValue("");
});

test("add-listing authentication continues into land publishing and editing", async ({ page }) => {
  await page.goto("/");
  await english(page);
  const credentials = await account(page);
  expect((await page.request.post("/api/logout", { headers })).status()).toBe(200);
  try {
    await page.reload();
    await page.getByRole("link", { name: "Add a listing", exact: true }).click();
    const modal = page.getByRole("dialog");
    await modal.getByLabel("Email address").fill(credentials.email);
    await modal.getByLabel("Password", { exact: true }).fill(credentials.password);
    await modal.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(modal).toHaveCount(0);
    await basics(page, true);
    await expect(page.getByLabel("Bedrooms", { exact: true })).toHaveCount(0);
    await page.getByLabel("Land area (m²)", { exact: true }).fill("725.5");
    await page.getByRole("combobox", { name: "Planning designation", exact: true }).selectOption("intravilan");
    await page.getByRole("combobox", { name: "Land use", exact: true }).selectOption("residential");
    await page.getByLabel("Road frontage (m)", { exact: true }).fill("12.5");
    await page.getByRole("combobox", { name: "Road access", exact: true }).selectOption("public-road");
    await page.getByText("More property details", { exact: true }).click();
    await page.getByRole("combobox", { name: "Water", exact: true }).selectOption("connected");
    await page.getByLabel("TVA treatment").selectOption("excluded");
    await page.getByLabel("TVA rate (%)").fill("21");
    await page.getByRole("button", { name: "Publish property", exact: true }).click();
    await expect(page).toHaveURL(/\/homes\/[0-9a-f-]{36}$/);
    const id = page.url().split("/").at(-1)!;
    const payload = (await (await page.request.get(`/api/my-listings/${id}`)).json()).listing;
    expect(payload).toMatchObject({ market: "ro", type: "Land", schemaVersion: 2,
      details: { areaSqm: 725.5, frontageM: 12.5, designation: "intravilan", use: "residential", water: "connected" },
      terms: { vat: { status: "excluded", rate: 21 } } });
    await expect(page.locator(".detail-facts")).toContainText("725.5 m²");
    await page.getByRole("link", { name: "Edit posting", exact: true }).first().click();
    await expect(page.getByLabel("Land area (m²)", { exact: true })).toHaveValue("725.5");
    await page.getByLabel("Land area (m²)", { exact: true }).fill("800.25");
    await page.locator('[name="confirmed"]').check();
    await page.getByRole("button", { name: "Save property", exact: true }).click();
    await expect(page.locator(".detail-facts")).toContainText("800.25 m²");
    await page.locator(".language-switch select").selectOption("ro");
    await expect(page.getByRole("main")).toContainText("User-written Romanian-market property description remains unchanged.");
    await page.goto("/");
    await expect(page.locator(".owned-property")).toHaveCount(1);
  } finally {
    expect((await page.request.delete("/api/account", { headers, data: { password: credentials.password } })).status()).toBe(200);
  }
});

test("Romanian building editor round-trips metric area without changing canonical API units", async ({ page }) => {
  await page.goto("/");
  await english(page);
  const credentials = await account(page);
  try {
    await page.goto("/post");
    await basics(page, false);
    await page.getByLabel("Rooms", { exact: true }).fill("3");
    await page.getByLabel("Bathrooms", { exact: true }).fill("1");
    await page.getByLabel("Usable interior area (m²)", { exact: true }).fill("65.5");
    await page.getByLabel("Year built", { exact: true }).fill("2024");
    await expect(page.getByLabel("Bedrooms", { exact: true })).toHaveCount(0);
    await expect(page.locator('[name="details.plotAreaSqm"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Publish property", exact: true }).click();
    await expect(page).toHaveURL(/\/homes\/[0-9a-f-]{36}$/);
    const id = page.url().split("/").at(-1)!;
    const listing = (await (await page.request.get(`/api/my-listings/${id}`)).json()).listing;
    expect(listing).toMatchObject({ schemaVersion: 2, details: { usableAreaSqm: 65.5, rooms: 3 } });
    expect(listing.details).not.toHaveProperty("bedrooms");
    await expect(page.locator(".detail-facts")).toContainText("65.5 m²");
    await page.getByRole("link", { name: "Edit posting", exact: true }).first().click();
    await expect(page.getByLabel("Usable interior area (m²)", { exact: true })).toHaveValue("65.5");
  } finally {
    expect((await page.request.delete("/api/account", { headers, data: { password: credentials.password } })).status()).toBe(200);
  }
});
