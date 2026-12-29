import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { operatorDatabase } from "./operator";
import type { CompleteListing, Listing, User } from "../../src/lib/types";
import { listings as sampleListings } from "../../src/lib/listings";
import { listingInputSchema, listingPayload } from "../../src/lib/property-schema";
import { defaultTerms } from "../../src/lib/property-model";
import { readFile } from "node:fs/promises";
import { absoluteImagePath } from "../../src/lib/media-files";

const origin = "http://127.0.0.1:3100";
const headers = { origin };
test("sample photos and account uploads are files, and deleting a copied profile removes only its owner's files", async ({ page, browser }) => {
  await page.goto("/");
  const sampleUrl = sampleListings[0].photos[0];
  const sample = await page.request.get(sampleUrl);
  expect(sample.status()).toBe(200);
  expect(sample.headers()["content-type"]).toBe("image/jpeg");
  expect((await page.request.get("/api/sample-media/not-a-sample.jpg")).status()).toBe(404);
  expect((await page.request.post("/api/auth", { headers, data: {
    action: "login", email: "admin@example.test", password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD,
  } })).status()).toBe(200);
  const file = await photoFile(page);
  const originalUrl = await upload(page.request, file);
  const password = `Photo-copy-${randomUUID()}`;
  const email = `photo-copy-${randomUUID()}@example.test`;
  const created = await page.request.post("/api/admin/users", { headers, data: {
    name: "Photo-copy user", email, password, role: "user", avatarUrl: originalUrl,
  } });
  expect(created.status()).toBe(201);
  const { user }: { user: User } = await created.json();
  expect(user.avatarUrl).not.toBe(originalUrl);
  const copiedUrl = user.avatarUrl!;
  expect(await (await page.request.get(copiedUrl)).body()).toEqual(file.buffer);
  const connection = operatorDatabase();
  let copiedPath = "";
  try {
    const photo = await connection.prepare("SELECT * FROM media_files WHERE id = ?").get(copiedUrl.slice("/api/media/".length));
    expect(photo?.owner_id).toBe(user.id);
    expect(photo).not.toHaveProperty("bytes");
    copiedPath = absoluteImagePath(String(photo?.file_path));
    expect(await readFile(copiedPath)).toEqual(file.buffer);
    expect(await readFile(absoluteImagePath(`samples/${sampleUrl.split("/").at(-1)}`))).toEqual(await sample.body());
  } finally { await connection.close(); }
  const account = await browser.newContext({ baseURL: origin });
  try {
    expect((await account.request.post("/api/auth", { headers, data: { action: "login", email, password } })).status()).toBe(200);
    expect((await account.request.delete("/api/account", { headers, data: { password } })).status()).toBe(200);
    await expect(readFile(copiedPath)).rejects.toThrow("ENOENT");
    expect((await page.request.get(copiedUrl)).status()).toBe(404);
    expect(await (await page.request.get(originalUrl)).body()).toEqual(file.buffer);
  } finally { await account.close(); }
});
async function signup(request: APIRequestContext, name: string) {
  const credentials = { name, email: `posting-${randomUUID()}@example.test`, password: `Test-${randomUUID()}` };
  const response = await request.post("/api/auth", { headers, data: { action: "signup", ...credentials } });
  expect(response.status()).toBe(200);
  const { user }: { user: User } = await response.json();
  return { ...credentials, user };
}
test("main-page add listing signs in first and continues into the property editor", async ({ page }) => {
  const account = await signup(page.request, "New listing owner");
  expect((await page.request.post("/api/logout", { headers })).status()).toBe(200);
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto("/");
    const action = page.getByRole("link", { name: "Add a listing", exact: true });
    const navigation = page.getByRole("navigation", { name: "Main navigation" });
    await expect(action).toHaveCount(1);
    await expect(action).toBeVisible();
    await expect(navigation.getByRole("link", { name: "Add a listing", exact: true })).toBeVisible();
    await expect(navigation.getByRole("link", { name: "Post a property", exact: true })).toHaveCount(0);
    await expect(page.getByRole("main").getByRole("link", { name: "Add a listing", exact: true })).toHaveCount(0);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(action).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
    await action.click();
    await expect(page).toHaveURL(/\/post$/);
    const modal = page.getByRole("dialog");
    await expect(modal.getByLabel("Email address")).toBeVisible();
    await expect(page.getByLabel("Street address")).toHaveCount(0);
    await modal.getByRole("button", { name: "Close dialog", exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Sign in to post a property." })).toBeVisible();
    await page.getByRole("main").getByRole("button", { name: "Sign in", exact: true }).click();
    await modal.getByLabel("Email address").fill(account.email);
    await modal.getByLabel("Password", { exact: true }).fill(account.password);
    await modal.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(page.getByLabel("Street address")).toBeVisible();
    await expect(page.getByRole("button", { name: "Publish property", exact: true })).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Welcome back, New listing owner." })).toBeVisible();
    await expect(action).toHaveCount(1);
    await expect(navigation.getByRole("link", { name: "Add a listing", exact: true })).toBeVisible();
    await page.setViewportSize({ width: 320, height: 844 });
    await expect(action).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await action.click();
    await expect(page.getByLabel("Street address")).toBeVisible();
    await expect(modal).toHaveCount(0);
  } finally {
    expect((await page.request.post("/api/auth", { headers, data: { action: "login", email: account.email, password: account.password } })).status()).toBe(200);
    expect((await page.request.delete("/api/account", { headers, data: { password: account.password } })).status()).toBe(200);
  }
});
async function photoFile(page: Page) {
  const encoded = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 600; canvas.height = 400;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#eaf1e6"; context.fillRect(0, 0, 600, 400);
    context.fillStyle = "#245c48"; context.fillRect(170, 150, 260, 200);
    context.beginPath(); context.moveTo(130, 150); context.lineTo(300, 30); context.lineTo(470, 150); context.closePath(); context.fill();
    context.fillStyle = "#faf9f6"; context.fillRect(210, 190, 60, 60); context.fillRect(330, 190, 60, 60);
    context.fillStyle = "#c17b38"; context.fillRect(275, 270, 50, 80);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  return { name: "test-home.png", mimeType: "image/png", buffer: Buffer.from(encoded, "base64") };
}
async function upload(request: APIRequestContext, file: Awaited<ReturnType<typeof photoFile>>) {
  const response = await request.post("/api/media", { headers, multipart: { file } });
  expect(response.status()).toBe(201);
  return (await response.json()).url as string;
}
const listingInput = (url: string, mode: "buy" | "rent" = "buy") => ({
  schemaVersion: 2, market: "us", mode, price: mode === "buy" ? 675000 : 2750, address: `100 Posting ${randomUUID().slice(0, 8)} Lane`,
  neighborhood: "Zilker", city: "Austin, TX", zip: "78704",
  type: "House", lat: 30.25, lng: -97.77, photos: [url],
  description: "A welcoming home with a private garden and a bright kitchen.",
  highlights: ["Private garden"], details: { bedrooms: 3, bathrooms: 2, usableAreaSqm: 167.225472, plotAreaSqm: 809.37128448, yearBuilt: 2020, parkingSpaces: 2 },
  terms: { ...defaultTerms("us"), petPolicy: mode === "rent" ? "cats-and-dogs" : "unknown",
    available: mode === "rent" ? "Available now" : null, fees: mode === "rent" ? "$1200 refundable deposit; utilities extra." : null },
});
async function publish(request: APIRequestContext, url: string, mode: "buy" | "rent" = "buy") {
  const response = await request.post("/api/my-listings", { headers, data: { listing: listingInput(url, mode), confirmed: true } });
  expect(response.status()).toBe(201);
  return (await response.json()).listing as CompleteListing;
}
test("US land editor retains square-foot and foot presentation with SI storage", async ({ page }) => {
  const owner = await signup(page.request, "US Land Owner");
  try {
    await page.goto("/post");
    await page.getByRole("combobox", { name: "Home type", exact: true }).selectOption("Land");
    await page.locator('[name="price"]').fill("150000");
    await page.getByLabel("Street address").fill("100 Test Plot Lane");
    await page.getByLabel("City and state").fill("Austin, TX");
    await page.getByLabel("ZIP code").fill("78704");
    await page.getByLabel("Land area (sq ft)", { exact: true }).fill("10763.91");
    await page.getByLabel("Road frontage (ft)", { exact: true }).fill("65.6168");
    await page.getByLabel("Description", { exact: true }).fill("A fictional test plot with road frontage.");
    await page.getByLabel("Latitude", { exact: true }).fill("30.25");
    await page.getByLabel("Longitude", { exact: true }).fill("-97.77");
    await page.locator('input[type="file"]').setInputFiles(await photoFile(page));
    await expect(page.locator(".photo-preview img")).toHaveCount(1);
    await page.locator('[name="confirmed"]').check();
    await page.getByRole("button", { name: "Publish property", exact: true }).click();
    await expect(page).toHaveURL(/\/homes\/[0-9a-f-]{36}$/);
    const id = page.url().split("/").at(-1)!;
    const listing = (await (await page.request.get(`/api/my-listings/${id}`)).json()).listing as Listing;
    expect(listing.market).toBe("us");
    if (listing.type !== "Land") throw new Error("Expected a land listing.");
    expect(listing.details.areaSqm).toBeCloseTo(1000);
    expect(listing.details.frontageM).toBeCloseTo(20);
    expect(listing).not.toHaveProperty("sqft");
    await expect(page.locator(".detail-facts")).toContainText("10,763.91 sqft");
    await expect(page.locator(".detail-price")).toHaveText("$150,000");
    await page.getByRole("link", { name: "Edit posting", exact: true }).first().click();
    await expect(page.getByLabel("Land area (sq ft)", { exact: true })).toHaveValue("10763.91");
    await expect(page.getByLabel("Road frontage (ft)", { exact: true })).toHaveValue("65.6168");
  } finally {
    expect((await page.request.delete("/api/account", { headers, data: { password: owner.password } })).status()).toBe(200);
  }
});

for (const role of ["user", "broker"] as const) {
  test(`personal home prioritizes messages and editable postings for a ${role}`, async ({ page, browser }, testInfo) => {
    const admin = await browser.newContext({ baseURL: origin });
    const first = await browser.newContext({ baseURL: origin });
    const second = await browser.newContext({ baseURL: origin });
    const ids: string[] = [];
    try {
      let owner: { user: User; password: string };
      if (role === "user") owner = await signup(page.request, "Home User");
      else {
        expect((await admin.request.post("/api/auth", { headers, data: { action: "login", email: "admin@example.test", password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD } })).status()).toBe(200);
        const credentials = { name: "Home Broker", email: `home-${randomUUID()}@example.test`, password: `Home-${randomUUID()}`, role };
        const response = await admin.request.post("/api/admin/users", { headers, data: credentials });
        expect(response.status()).toBe(201);
        owner = { user: (await response.json()).user, password: credentials.password };
        expect((await page.request.post("/api/auth", { headers, data: { action: "login", email: credentials.email, password: credentials.password } })).status()).toBe(200);
      }
      ids.push(owner.user.id);
      await page.goto("/");
      await expect(page.getByRole("heading", { name: `Welcome back, ${owner.user.name}.` })).toBeVisible();
      const file = await photoFile(page);
      const photo = await upload(page.request, file);
      const sale = await publish(page.request, photo);
      const rental = await publish(page.request, photo, "rent");
      expect((await page.request.patch(`/api/my-listings/${rental.id}`, { headers, data: { status: "withdrawn" } })).status()).toBe(200);
      const earlier = await signup(first.request, "Earlier Home Visitor");
      const later = await signup(second.request, "Latest Home Visitor");
      ids.push(earlier.user.id, later.user.id);
      const otherPosting = await publish(first.request, await upload(first.request, file));
      const open = async (request: APIRequestContext, message: string) => {
        const response = await request.post("/api/conversations", { headers, data: { listingId: sale.id, message, clientId: randomUUID() } });
        expect(response.status()).toBe(201);
        return (await response.json()).id as string;
      };
      const earlierId = await open(first.request, "An earlier question about your home.");
      const laterId = await open(second.request, "The latest question about your home.");
      await page.reload();
      const messages = page.getByRole("region", { name: "Messages", exact: true });
      const postings = page.getByRole("region", { name: "My postings", exact: true });
      await expect(postings.locator(".owned-property")).toHaveCount(2);
      await expect(postings).not.toContainText(otherPosting.address);
      await expect(postings.locator(".owned-property").filter({ hasText: rental.address })).toContainText("Withdrawn");
      await expect(messages.locator(".conversation-link")).toHaveCount(2);
      await expect(messages.locator(".conversation-link").first()).toContainText(later.user.name);
      await expect(messages.getByLabel("1 unread messages")).toHaveCount(2);
      await expect(page.locator(".search-toolbar")).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath("personal-home-desktop.png") });
      await messages.locator(".conversation-link").first().click();
      await expect(page).toHaveURL(new RegExp(`/messages/${laterId}$`));
      await expect(page.locator(".conversation-selected .unread-badge")).toHaveCount(0);
      await page.getByRole("textbox", { name: "Your message", exact: true }).fill("Thanks for asking. Let us discuss a viewing.");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await expect(page.locator(".message-bubble").last()).toContainText("Thanks for asking.");
      await page.getByRole("link", { name: "HomeAtlas home", exact: true }).click();
      await expect(messages.locator(".conversation-link")).toHaveCount(2);
      await expect(messages.locator(".conversation-link").first()).toContainText("Thanks for asking.");
      await expect(messages.locator(".conversation-link").first().locator(".unread-badge")).toHaveCount(0);
      expect((await first.request.post(`/api/conversations/${earlierId}/messages`, { headers, data: { message: "A new message for the home dashboard.", clientId: randomUUID() } })).status()).toBe(201);
      if (role === "broker") await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(messages.locator(".conversation-link").first()).toContainText("A new message for the home dashboard.");
      await expect(messages.locator(".conversation-link").first().getByLabel("2 unread messages")).toBeVisible();
      await postings.locator(".owned-property").filter({ hasText: sale.address }).getByRole("link", { name: "Edit property", exact: true }).click();
      await expect(page.getByLabel("Asking price ($)")).toHaveValue(String(sale.price));
      await page.getByLabel("Asking price ($)").fill("668000");
      await page.getByLabel(/I am authorized to post/).check();
      await page.getByRole("button", { name: "Save property", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/homes/${sale.id}$`));
      await page.getByRole("link", { name: "HomeAtlas home", exact: true }).click();
      await expect(postings.locator(".owned-property").filter({ hasText: sale.address })).toContainText("$668,000");
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      }
      await page.screenshot({ path: testInfo.outputPath("personal-home-mobile.png") });
      await page.getByRole("link", { name: "Buy a home", exact: true }).click();
      await expect(page.locator(".search-toolbar")).toBeVisible();
      await page.getByRole("link", { name: "Find a rental", exact: true }).click();
      await expect(page.getByRole("button", { name: "For rent", exact: true })).toHaveAttribute("aria-pressed", "true");
      const visitorPage = await first.newPage();
      await visitorPage.goto("/");
      await expect(visitorPage.locator(".dashboard-postings .owned-property")).toHaveCount(1);
      await expect(visitorPage.locator(".dashboard-postings")).toContainText(otherPosting.address);
      await expect(visitorPage.locator(".dashboard-postings")).not.toContainText(sale.address);
      await expect(visitorPage.locator(".dashboard-messages")).not.toContainText(later.user.name);
    } finally {
      const database = process.env.HOMEATLAS_TEST_DB;
      if (!database) throw new Error("Missing isolated test database.");
      const connection = operatorDatabase();
      try { for (const id of ids) await connection.prepare("DELETE FROM users WHERE id = ?").run(id); }
      finally { await connection.close(); }
      await admin.close(); await first.close(); await second.close();
    }
  });
}

test("personal home distinguishes empty and failed data and returns guests to discovery on logout", async ({ page }) => {
  const account = await signup(page.request, "Empty Home User");
  try {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Your first posting starts here." })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Your next conversation starts with a home." })).toBeVisible();
    await page.getByRole("link", { name: "Explore properties", exact: true }).click();
    await expect(page.locator(".search-toolbar")).toBeVisible();
    await page.getByRole("link", { name: "My home", exact: true }).click();
    await expect(page).toHaveURL(`${origin}/`);
    await page.route("**/api/my-listings", route => route.fulfill({ status: 500, json: { error: "Postings could not be loaded." } }));
    await page.route("**/api/conversations?*", route => route.fulfill({ status: 500, json: { error: "Messages could not be loaded." } }));
    await page.reload();
    await expect(page.locator(".dashboard-postings [role=alert]")).toHaveText("Postings could not be loaded.");
    await expect(page.locator(".dashboard-messages [role=alert]")).toHaveText("Messages could not be loaded.");
    await expect(page.getByRole("heading", { name: "Your first posting starts here." })).toHaveCount(0);
    await page.getByRole("button", { name: "Sign out Empty Home User", exact: true }).click();
    await expect(page.getByRole("heading", { name: /Find a place to/ })).toBeVisible();
    await expect(page.locator(".dashboard-layout")).toHaveCount(0);
    expect((await page.request.post("/api/auth", { headers, data: { action: "login", email: account.email, password: account.password } })).status()).toBe(200);
  } finally {
    expect((await page.request.delete("/api/account", { headers, data: { password: account.password } })).status()).toBe(200);
  }
});

test("expanded profiles and photo settings persist for users and brokers", async ({ page }, testInfo) => {
  const account = await signup(page.request, "Profile Test User");
  await page.goto("/profile");
  try {
    await page.getByLabel("Headline", { exact: true }).fill("Looking for my next Austin home");
    await page.getByLabel("Languages spoken").fill("English, Spanish");
    await page.getByLabel("Website", { exact: true }).fill("https://example.test");
    await page.getByLabel("Phone", { exact: true }).fill("(202) 555-0123");
    await page.getByLabel("Location", { exact: true }).fill("Austin, TX");
    await page.getByLabel("Preferred contact method").selectOption("in-app");
    await page.getByLabel("I am looking to").selectOption("buy");
    await page.getByLabel("Preferred areas").fill("Zilker, Mueller");
    await page.getByLabel("Minimum budget ($)").fill("450000");
    await page.getByLabel("Maximum budget ($)").fill("800000");
    await page.getByLabel("Preferred bedrooms").fill("3");
    await page.getByLabel("Target move date").fill("2027-03-01");
    const file = await photoFile(page);
    const uploaded = page.waitForResponse(r => r.url().endsWith("/api/media") && r.request().method() === "POST");
    await page.getByLabel("Profile photo", { exact: true }).setInputFiles(file);
    expect((await uploaded).status()).toBe(201);
    await expect(page.getByRole("button", { name: "Save profile", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Save profile", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("Profile updated.");
    await page.reload();
    await expect(page.getByLabel("Headline", { exact: true })).toHaveValue("Looking for my next Austin home");
    await expect(page.getByLabel("Maximum budget ($)")).toHaveValue("800000");
    await expect(page.getByLabel("Target move date")).toHaveValue("2027-03-01");
    const { user } = await (await page.request.get("/api/me")).json();
    expect(user.avatarUrl).toMatch(/^\/api\/media\//);
    expect((await page.request.get(user.avatarUrl)).headers()["content-type"]).toBe("image/png");
    expect((await page.request.patch("/api/profile", { headers, data: { phone: "(202) 555-0144" } })).status()).toBe(200);
    expect((await (await page.request.get("/api/me")).json()).user).toMatchObject({ budgetMax: 800000, avatarUrl: user.avatarUrl, phone: "(202) 555-0144" });
    expect((await page.request.patch("/api/profile", { headers, data: { budgetMin: 900000 } })).status()).toBe(400);
    expect((await page.request.post("/api/media", { headers, multipart: { file: { name: "fake.png", mimeType: "image/png", buffer: Buffer.from("<svg onload='alert(1)'></svg>") } } })).status()).toBe(400);
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
    await page.screenshot({ path: testInfo.outputPath("profile-desktop.png") });
    await page.getByRole("button", { name: "Remove profile photo" }).click();
    await page.getByRole("button", { name: "Save profile", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("Profile updated.");
    expect((await (await page.request.get("/api/me")).json()).user.avatarUrl).toBe("");
  } finally {
    expect((await page.request.delete("/api/account", { headers, data: { password: account.password } })).status()).toBe(200);
  }
  expect((await page.request.post("/api/auth", { headers, data: { action: "login", email: "partner@example.test", password: process.env.HOMEATLAS_TEST_PASSWORD } })).status()).toBe(200);
  await page.goto("/profile");
  await page.getByLabel("Brokerage or company").fill("Test Garden Realty");
  await page.getByLabel("License number", { exact: true }).fill("DEMO-123");
  await page.getByLabel("Licensing state / region").fill("Texas");
  await page.getByLabel("Service areas").fill("Austin, Round Rock");
  await page.getByLabel("Specialties").fill("Sales, rentals");
  await page.getByLabel("Years of experience").fill("8");
  await page.getByRole("button", { name: "Save profile", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Profile updated.");
  await page.reload();
  await expect(page.getByLabel("License number", { exact: true })).toHaveValue("DEMO-123");
  expect((await (await page.request.get("/api/me")).json()).user).toMatchObject({ company: "Test Garden Realty", yearsExperience: 8, role: "broker" });
});

test("a user publishes, edits and withdraws a property and exchanges private messages with an interested user", async ({ page, browser }, testInfo) => {
  test.setTimeout(150000);
  const account = await signup(page.request, "Property Owner");
  const interested = await browser.newContext({ baseURL: origin });
  const stranger = await browser.newContext({ baseURL: origin });
  let photoUrl = "", listingId = "", conversationId = "";
  try {
    expect((await stranger.request.get("/api/my-listings")).status()).toBe(401);
    expect((await stranger.request.get("/api/conversations")).status()).toBe(401);
    await page.goto("/post");
    const address = `100 Garden ${randomUUID().slice(0, 8)} Lane`;
    await page.getByLabel("Asking price ($)").fill("675000");
    await page.getByLabel("Street address").fill(address);
    await page.getByLabel("City and state").fill("Austin, TX");
    await page.getByLabel("ZIP code").fill("78704");
    await page.getByLabel("Neighborhood", { exact: true }).fill("Zilker");
    await page.getByLabel("Bedrooms", { exact: true }).fill("3");
    await page.getByLabel("Bathrooms", { exact: true }).fill("2");
    await page.getByLabel("Interior area (sq ft)").fill("1800");
    await page.getByLabel("Plot area (sq ft)", { exact: true }).fill("8712");
    await page.getByLabel("Year built").fill("2020");
    await page.getByLabel("Description", { exact: true }).fill("A bright home with a private garden and a welcoming kitchen.");
    await page.getByLabel("Highlights (one per line)").fill("Private garden\nDedicated parking");
    await page.getByLabel("Latitude", { exact: true }).fill("30.25");
    await page.getByLabel("Longitude", { exact: true }).fill("-97.77");
    const uploaded = page.waitForResponse(r => r.url().endsWith("/api/media") && r.request().method() === "POST");
    await page.getByLabel("Property photos", { exact: true }).setInputFiles(await photoFile(page));
    const uploadResult = await uploaded;
    expect(uploadResult.status()).toBe(201); photoUrl = (await uploadResult.json()).url;
    await expect(page.getByRole("button", { name: "Publish property", exact: true })).toBeEnabled();
    await page.getByLabel(/I am authorized to post/).check();
    await page.getByRole("button", { name: "Publish property", exact: true }).click();
    await expect(page).toHaveURL(/\/homes\/[0-9a-f-]{36}$/);
    listingId = page.url().split("/").at(-1)!;
    await expect(page.getByRole("heading", { name: address, exact: true })).toBeVisible();
    await expect(page.locator(".owner-contact")).toContainText("Property Owner");
    await expect(page.locator(".gallery-tile-0")).toBeVisible();
    await page.getByRole("button", { name: "Save home", exact: true }).click();
    await page.getByRole("link", { name: /Saved homes/ }).click();
    await expect(page.locator(".property-card")).toHaveCount(1);
    await expect(page.locator(".property-card")).toContainText(address);
    await page.goto(`/?q=${encodeURIComponent(address)}`);
    await expect(page.locator(".property-card")).toHaveCount(1);
    await expect(page.locator(".map-price")).toHaveCount(1);
    const publicResponse = await page.request.get(`/api/listings?q=${encodeURIComponent(address)}`);
    const publicData = await publicResponse.json();
    expect(publicData.listings[0].owner).not.toHaveProperty("email");
    expect(publicData.listings[0].owner).not.toHaveProperty("phone");
    await signup(interested.request, "Interested Buyer");
    const buyerPage = await interested.newPage();
    await buyerPage.goto(`/homes/${listingId}`);
    await buyerPage.getByLabel("Message the poster").fill("Is this home still available for a tour?");
    await buyerPage.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(buyerPage).toHaveURL(/\/messages\/[0-9a-f-]{36}$/);
    conversationId = buyerPage.url().split("/").at(-1)!;
    await expect(buyerPage.getByRole("log")).toContainText("Is this home still available for a tour?");
    expect((await interested.request.get(`/api/my-listings/${listingId}`)).status()).toBe(404);
    expect((await interested.request.patch(`/api/my-listings/${listingId}`, { headers, data: { status: "withdrawn" } })).status()).toBe(404);
    expect((await interested.request.patch("/api/profile", { headers, data: { avatarUrl: photoUrl } })).status()).toBe(400);
    await signup(stranger.request, "Unrelated Account");
    expect((await stranger.request.get(`/api/conversations/${conversationId}`)).status()).toBe(404);
    expect((await stranger.request.post(`/api/conversations/${conversationId}/messages`, { headers, data: { message: "Unauthorized", clientId: randomUUID() } })).status()).toBe(404);
    expect((await stranger.request.post(`/api/conversations/${conversationId}/read`, { headers, data: { throughId: 1 } })).status()).toBe(404);
    expect((await (await stranger.request.get("/api/conversations")).json()).conversations).toEqual([]);
    await page.goto("/messages");
    await expect(page.locator(".conversation-link").filter({ hasText: address }).getByLabel("1 unread messages")).toBeVisible();
    await page.locator(".conversation-link").filter({ hasText: address }).click();
    await expect(page.getByRole("log")).toContainText("Is this home still available for a tour?");
    await page.getByLabel("Your message", { exact: true }).fill("Yes, the home is available. What day works for you?");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(buyerPage.getByRole("log")).toContainText("What day works for you?");
    await buyerPage.reload();
    await expect(buyerPage.getByRole("log")).toContainText("What day works for you?");
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
    await page.screenshot({ path: testInfo.outputPath("messages-desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: testInfo.outputPath("messages-mobile.png") });
    await page.evaluate(() => Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }));
    for (let i = 1; i <= 55; i++) {
      expect((await interested.request.post(`/api/conversations/${conversationId}/messages`, {
        headers, data: { message: `Catch-up message ${String(i).padStart(2, "0")}`, clientId: randomUUID() },
      })).status()).toBe(201);
    }
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      window.dispatchEvent(new Event("focus"));
    });
    await expect(page.getByRole("log").getByText("Catch-up message 55", { exact: true })).toHaveCount(1);
    await expect(page.getByRole("log").getByText("Catch-up message 01", { exact: true })).toHaveCount(1);
    await page.goto(`/my-listings/${listingId}/edit`);
    await page.getByLabel("Listing purpose").selectOption("rent");
    await page.getByLabel("Monthly rent ($)").fill("2750");
    await page.getByLabel("Pet policy").selectOption("cats-and-dogs");
    await page.getByLabel("Availability", { exact: true }).fill("Available now");
    await page.getByLabel("Additional rental costs").fill("$1200 refundable deposit; utilities extra.");
    await page.getByLabel(/I am authorized to post/).check();
    await page.getByRole("button", { name: "Save property", exact: true }).click();
    await expect(page.getByRole("heading", { name: "A clearer look at costs" })).toBeVisible();
    await expect(page.locator(".rental-cost-box")).toContainText("$1200 refundable deposit");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("community-property-mobile.png") });
    const extendedListing = {
      ...listingInput(photoUrl, "rent"), address,
      description: "\u6f22".repeat(5000),
      highlights: Array.from({ length: 12 }, () => "\u6f22".repeat(80)),
    };
    const extendedRequest = { listing: extendedListing, confirmed: true };
    expect(Buffer.byteLength(JSON.stringify(extendedRequest))).toBeGreaterThan(16000);
    expect((await page.request.put(`/api/my-listings/${listingId}`, { headers, data: extendedRequest })).status()).toBe(200);
    expect((await (await page.request.get(`/api/my-listings/${listingId}`)).json()).listing.description).toBe(extendedListing.description);
    await page.goto(`/?mode=rent&q=${encodeURIComponent(address)}`);
    await expect(page.locator(".property-card")).toHaveCount(1);
    await expect(page.locator(".card-price")).toContainText("$2,750/mo");
    await page.goto("/my-listings");
    await page.getByRole("button", { name: "Withdraw posting", exact: true }).click();
    await expect(page.locator(".owned-property")).toContainText("Withdrawn");
    expect((await interested.request.get(`/homes/${listingId}`)).status()).toBe(404);
    expect((await page.request.delete(`/api/favorites/${listingId}`, { headers })).status()).toBe(200);
    expect((await (await page.request.get("/api/me")).json()).favorites).not.toContain(listingId);
    expect((await page.request.put(`/api/favorites/${listingId}`, { headers })).status()).toBe(404);
    const retryKey = randomUUID();
    for (let i = 0; i < 2; i++) expect((await interested.request.post(`/api/conversations/${conversationId}/messages`, { headers, data: { message: "Please let me know if it becomes available again.", clientId: retryKey } })).status()).toBe(201);
    const thread = await (await interested.request.get(`/api/conversations/${conversationId}`)).json();
    expect(thread.messages.filter((m: { body: string }) => m.body.startsWith("Please let me"))).toHaveLength(1);
    await page.getByRole("button", { name: "Republish property", exact: true }).click();
    await expect(page.locator(".owned-property")).toContainText("Published");
    expect((await interested.request.get(`/homes/${listingId}`)).status()).toBe(200);
  } finally {
    expect((await page.request.delete("/api/account", { headers, data: { password: account.password } })).status()).toBe(200);
    if (listingId) expect((await interested.request.get(`/homes/${listingId}`)).status()).toBe(404);
    if (conversationId) expect((await interested.request.get(`/api/conversations/${conversationId}`)).status()).toBe(404);
    if (photoUrl) expect((await interested.request.get(photoUrl)).status()).toBe(404);
    await interested.close(); await stranger.close();
  }
});

test("brokers and admins can post, and impersonated property actions retain the real admin audit identity", async ({ page, browser }) => {
  const admin = await browser.newContext({ baseURL: origin });
  const broker = await browser.newContext({ baseURL: origin });
  const buyer = await browser.newContext({ baseURL: origin });
  const target = await browser.newContext({ baseURL: origin });
  const file = await photoFile(page);
  let brokerListing = "", adminListing = "", targetPassword = "", targetEmail = "";
  try {
    expect((await admin.request.post("/api/auth", { headers, data: { action: "login", email: "admin@example.test", password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD } })).status()).toBe(200);
    const realAdmin = (await (await admin.request.get("/api/me")).json()).user;
    const adminPhoto = await upload(admin.request, file);
    adminListing = (await publish(admin.request, adminPhoto)).id;
    expect((await broker.request.post("/api/auth", { headers, data: { action: "login", email: "partner@example.test", password: process.env.HOMEATLAS_TEST_PASSWORD } })).status()).toBe(200);
    brokerListing = (await publish(broker.request, await upload(broker.request, file), "rent")).id;
    expect((await broker.request.patch(`/api/my-listings/${adminListing}`, { headers, data: { status: "withdrawn" } })).status()).toBe(404);
    targetPassword = `Test-${randomUUID()}`; targetEmail = `target-${randomUUID()}@example.test`;
    const response = await admin.request.post("/api/admin/users", { headers, data: { name: "Impersonated Poster", email: targetEmail, password: targetPassword, role: "user", avatarUrl: adminPhoto } });
    expect(response.status()).toBe(201);
    const { user: poster } = await response.json();
    expect(poster.avatarUrl).not.toBe(adminPhoto);
    expect((await admin.request.get(adminPhoto)).status()).toBe(200);
    expect((await admin.request.post("/api/admin/impersonation", { headers, data: { userId: poster.id } })).status()).toBe(200);
    expect((await admin.request.patch("/api/profile", { headers, data: { headline: "Local property owner" } })).status()).toBe(200);
    const listing = await publish(admin.request, await upload(admin.request, file), "rent");
    expect(listing.owner?.id).toBe(poster.id);
    const interested = await signup(buyer.request, "Message Participant");
    const opened = await buyer.request.post("/api/conversations", { headers, data: { listingId: listing.id, message: "Is the rental still available?", clientId: randomUUID() } });
    expect(opened.status()).toBe(201);
    const { id } = await opened.json();
    expect((await admin.request.post(`/api/conversations/${id}/messages`, { headers, data: { message: "Yes, it is still available.", clientId: randomUUID() } })).status()).toBe(201);
    expect((await admin.request.delete("/api/admin/impersonation", { headers })).status()).toBe(200);
    expect((await admin.request.get(`/api/conversations/${id}`)).status()).toBe(404);
    expect((await admin.request.get(`/api/my-listings/${listing.id}`)).status()).toBe(404);
    const database = process.env.HOMEATLAS_TEST_DB;
    if (!database) throw new Error("Missing isolated test database.");
    const connection = operatorDatabase();
    try {
      const events = await connection.prepare("SELECT actor,subject,action FROM audit WHERE subject = ?").all(poster.id);
      for (const action of ["publish-property", "send-message"]) expect(events).toContainEqual({ actor: realAdmin.id, subject: poster.id, action });
    } finally { await connection.close(); }
    expect((await target.request.post("/api/auth", { headers, data: { action: "login", email: targetEmail, password: targetPassword } })).status()).toBe(200);
    expect((await target.request.get("/api/my-listings")).status()).toBe(200);
    expect((await buyer.request.delete("/api/account", { headers, data: { password: interested.password } })).status()).toBe(200);
  } finally {
    await admin.request.delete("/api/admin/impersonation", { headers });
    if (adminListing) expect((await admin.request.patch(`/api/my-listings/${adminListing}`, { headers, data: { status: "withdrawn" } })).status()).toBe(200);
    if (brokerListing) expect((await broker.request.patch(`/api/my-listings/${brokerListing}`, { headers, data: { status: "withdrawn" } })).status()).toBe(200);
    if (targetEmail) {
      await target.request.post("/api/auth", { headers, data: { action: "login", email: targetEmail, password: targetPassword } });
      expect((await target.request.delete("/api/account", { headers, data: { password: targetPassword } })).status()).toBe(200);
    }
    await admin.close(); await broker.close(); await buyer.close(); await target.close();
  }
});

test("assigned sample properties retain their URLs and photos and expose editing only to their owner", async ({ page, browser }) => {
  const account = await signup(page.request, "Sample Property Owner");
  const admin = await browser.newContext({ baseURL: origin });
  const outsider = await browser.newContext({ baseURL: origin });
  let assigned = false, conversationId = "";
  let interested: Awaited<ReturnType<typeof signup>> | undefined;
  try {
    expect((await page.request.post("/api/admin/sample-properties", { headers, data: { ownerId: account.user.id } })).status()).toBe(403);
    expect((await admin.request.post("/api/auth", { headers, data: { action: "login", email: "admin@example.test", password: process.env.HOMEATLAS_TEST_ADMIN_PASSWORD } })).status()).toBe(200);
    const response = await admin.request.post("/api/admin/sample-properties", { headers, data: { ownerId: account.user.id } });
    expect(response.status()).toBe(200); assigned = true;
    expect(await response.json()).toEqual({ assigned: 18, total: 18 });
    expect((await (await admin.request.post("/api/admin/sample-properties", { headers, data: { ownerId: account.user.id } })).json()).assigned).toBe(0);
    const connection = operatorDatabase();
    try {
      const row = await connection.prepare("SELECT payload FROM property_listings WHERE id = ?").get("ha-01");
      const migrated = { ...JSON.parse(String(row?.payload)), migration: { generatedFields: ["heating"] } };
      await connection.prepare("UPDATE property_listings SET payload = ? WHERE id = ?").run(JSON.stringify(migrated), "ha-01");
    } finally { await connection.close(); }
    await page.goto("/my-listings");
    await expect(page.locator(".owned-property")).toHaveCount(18);
    await page.goto("/homes/ha-01");
    await expect(page.locator(".gallery-demo-tag")).toContainText("SAMPLE PROPERTY");
    await page.locator(".detail-breadcrumb").getByRole("link", { name: "Edit posting", exact: true }).click();
    await expect(page).toHaveURL(/\/my-listings\/ha-01\/edit$/);
    await expect(page.getByText("Some details were generated while migrating this listing. Review them before saving.")).toBeVisible();
    await expect(page.locator(".photo-preview")).toHaveCount(sampleListings[0].photos.length);
    await page.getByLabel("Asking price ($)").fill("699000");
    await page.getByRole("textbox", { name: "Description", exact: true }).fill("An edited sample property with a welcoming garden and bright kitchen.");
    await page.getByLabel(/I am authorized to post/).check();
    await page.getByRole("button", { name: "Save property", exact: true }).click();
    await expect(page).toHaveURL(/\/homes\/ha-01$/);
    await expect(page.locator(".detail-price")).toHaveText("$699,000");
    await page.reload();
    await expect(page.locator(".detail-price")).toHaveText("$699,000");
    const inventory = (await (await page.request.get("/api/listings")).json()).listings as Listing[];
    expect(inventory.filter(listing => listing.id === "ha-01")).toHaveLength(1);
    expect(inventory.find(listing => listing.id === "ha-01")?.photos).toEqual(sampleListings[0].photos);
    expect(inventory.find(listing => listing.id === "ha-01")).not.toHaveProperty("migration");
    interested = await signup(outsider.request, "Sample Property Visitor");
    const visitor = await outsider.newPage();
    await visitor.goto("/homes/ha-01");
    await expect(visitor.getByRole("link", { name: "Edit posting", exact: true })).toHaveCount(0);
    const edited = listingInputSchema.parse(listingPayload(inventory.find(listing => listing.id === "ha-01")!));
    expect((await outsider.request.put("/api/my-listings/ha-01", { headers, data: { listing: edited, confirmed: true } })).status()).toBe(404);
    expect((await outsider.request.post("/api/my-listings", { headers, data: { listing: edited, confirmed: true } })).status()).toBe(400);
    const opened = await outsider.request.post("/api/conversations", { headers, data: { listingId: "ha-01", message: "Can we discuss this sample home?", clientId: randomUUID() } });
    expect(opened.status()).toBe(201); conversationId = (await opened.json()).id;
    expect((await page.request.get(`/api/conversations/${conversationId}`)).status()).toBe(200);
    expect((await page.request.patch("/api/my-listings/ha-01", { headers, data: { status: "withdrawn" } })).status()).toBe(200);
    expect((await outsider.request.get("/homes/ha-01")).status()).toBe(404);
    expect(((await (await outsider.request.get("/api/listings")).json()).listings as Listing[]).some(listing => listing.id === "ha-01")).toBe(false);
    expect((await page.request.patch("/api/my-listings/ha-01", { headers, data: { status: "active" } })).status()).toBe(200);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto("/homes/ha-01");
    await expect(page.locator(".detail-mobile-cta").getByRole("link", { name: "Edit posting", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    expect((await page.request.delete("/api/account", { headers, data: { password: account.password } })).status()).toBe(200);
    if (assigned) {
      expect((await outsider.request.get("/homes/ha-01")).status()).toBe(404);
      if (conversationId) expect((await outsider.request.get(`/api/conversations/${conversationId}`)).status()).toBe(404);
      const database = process.env.HOMEATLAS_TEST_DB;
      if (!database) throw new Error("Missing isolated test database.");
      const connection = operatorDatabase();
      try {
        const remove = connection.prepare("DELETE FROM assigned_sample_properties WHERE listing_id = ?");
        for (const listing of sampleListings) await remove.run(listing.id);
      } finally { await connection.close(); }
    }
    if (interested) expect((await outsider.request.delete("/api/account", { headers, data: { password: interested.password } })).status()).toBe(200);
    await admin.close(); await outsider.close();
  }
});
