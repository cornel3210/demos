import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { listings } from "../../src/lib/listings";

test("property photos gently zoom on hover and focus without motion when reduced", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const card = page.locator(".card-image").first();
  const cardPhoto = card.locator("img");
  const scale = () => cardPhoto.evaluate(image => new DOMMatrixReadOnly(getComputedStyle(image).transform).a);
  await card.hover();
  await expect.poll(scale).toBeCloseTo(1.05, 3);
  await page.mouse.move(0, 0);
  await expect.poll(scale).toBe(1);
  await card.getByRole("link").focus();
  await expect.poll(scale).toBeCloseTo(1.05, 3);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(scale).toBe(1);
  await page.goto("/homes/ha-01");
  const tile = page.locator(".gallery-tile").first();
  const photo = tile.locator("img");
  const galleryScale = () => photo.evaluate(image => new DOMMatrixReadOnly(getComputedStyle(image).transform).a);
  await tile.hover();
  await expect.poll(galleryScale).toBe(1);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(galleryScale).toBeCloseTo(1.05, 3);
  await page.mouse.move(0, 0);
  await expect.poll(galleryScale).toBe(1);
  await page.keyboard.press("Tab");
  await tile.focus();
  await expect.poll(galleryScale).toBeCloseTo(1.05, 3);
});

test("simulated Entra signup delegates verification and preserves the destination and pending favorite", async ({ page }) => {
  await page.route("**/api/auth/config", route => route.fulfill({ json: { provider: "entra" } }));
  const requests: Record<string, unknown>[] = [];
  await page.route("**/api/auth/entra/start", async route => {
    requests.push(route.request().postDataJSON());
    await route.fulfill(requests.length === 1 ? { status: 503, json: { error: "Synthetic provider unavailable." } } :
      { json: { url: "/simulated-entra-provider" } });
  });
  await page.route("**/simulated-entra-provider", route => route.fulfill({ contentType: "text/html", body: "<h1>Simulated hosted signup</h1>" }));
  await page.goto("/?mode=buy");
  await page.getByRole("button", { name: "Save 2408 Willow Creek Drive", exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByRole("button", { name: "Continue with Entra External ID" }).click();
  await expect(modal.getByRole("alert")).toHaveText("Synthetic provider unavailable.");
  expect(requests[0]).toEqual({ intent: "login", returnTo: "/?mode=buy", favoriteId: "ha-01" });
  await modal.getByRole("button", { name: "Create an account" }).click();
  await expect(modal).toContainText("Microsoft will verify your email with a code");
  await expect(modal.locator("input")).toHaveCount(0);
  await modal.getByRole("button", { name: "Create verified account with Entra" }).click();
  await expect(page).toHaveURL(/\/simulated-entra-provider$/);
  expect(requests[1]).toEqual({ intent: "signup", returnTo: "/?mode=buy", favoriteId: "ha-01" });
});

test("auth configuration errors never fall back to local passwords and retry recovers", async ({ page }) => {
  let attempts = 0;
  await page.route("**/api/auth/config", route => route.fulfill(++attempts === 1 ?
    { status: 503, json: { error: "Synthetic configuration outage." } } : { json: { provider: "entra" } }));
  await page.goto("/saved");
  await page.getByRole("button", { name: "Sign in to your collection" }).click();
  const modal = page.getByRole("dialog");
  await expect(modal.getByRole("alert")).toHaveText("Synthetic configuration outage.");
  await expect(modal.locator("input")).toHaveCount(0);
  await modal.getByRole("button", { name: "Retry" }).click();
  await expect(modal.getByRole("button", { name: "Continue with Entra External ID" })).toBeVisible();
  await expect(modal.locator("input")).toHaveCount(0);
});

test("simulated Entra account deletion asks for confirmation, not a HomeAtlas password", async ({ page }) => {
  await page.goto("/saved");
  const origin = new URL(page.url()).origin, password = `Demo-${randomUUID()}`;
  const signup = await page.request.post("/api/auth", {
    headers: { Origin: origin }, data: { action: "signup", name: "Deletion UI", email: `${randomUUID()}@example.test`, password },
  });
  expect(signup.status()).toBe(200);
  await page.reload();
  await page.route("**/api/auth/config", route => route.fulfill({ json: { provider: "entra" } }));
  let payload: unknown;
  await page.route("**/api/auth/entra/start", async route => {
    payload = route.request().postDataJSON();
    await route.fulfill({ json: { url: "/simulated-entra-deletion" } });
  });
  await page.route("**/simulated-entra-deletion", route => route.fulfill({ contentType: "text/html", body: "<h1>Simulated fresh authentication</h1>" }));
  await page.getByRole("button", { name: "Delete account", exact: true }).click();
  const modal = page.getByRole("dialog");
  await expect(modal.locator('input[type="password"]')).toHaveCount(0);
  await expect(modal).toContainText("Your Microsoft identity itself is not deleted.");
  await modal.getByRole("checkbox").check();
  await modal.getByRole("button", { name: "Confirm deletion with Microsoft" }).click();
  await expect(page).toHaveURL(/\/simulated-entra-deletion$/);
  expect(payload).toEqual({ intent: "delete", confirmed: true });
  expect((await page.request.delete("/api/account", { headers: { Origin: origin }, data: { password } })).status()).toBe(200);
});

test("map price previews show photos and details, support focus and retain marker selection", async ({ page }) => {
  await page.goto("/");
  const first = page.getByRole("button", { name: "2408 Willow Creek Drive, $685,000", exact: true });
  const preview = page.getByRole("article", { name: "Preview of 2408 Willow Creek Drive", exact: true });
  await first.hover();
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("$685,000");
  await expect(preview).toContainText("3 beds · 2 baths · 1,840 sqft");
  await expect(preview).toContainText("Illustrative photo");
  await expect.poll(() => preview.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  expect((await preview.boundingBox())!.width).toBeLessThanOrEqual(240);
  await preview.hover();
  await page.waitForTimeout(200);
  await expect(preview).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(preview).toHaveCount(0);
  await first.focus();
  await expect(preview).toBeVisible();
  await first.press("Escape");
  await expect(preview).toHaveCount(0);
  const second = page.getByRole("button", { name: "1506 Juniper Ridge Lane, $925,000", exact: true });
  await second.focus();
  await expect(page.locator(".map-property-preview")).toHaveCount(1);
  const secondPreview = page.getByRole("article", { name: "Preview of 1506 Juniper Ridge Lane", exact: true });
  await expect(secondPreview).toBeVisible();
  await second.click();
  await expect(second).toHaveAttribute("aria-pressed", "true");
  await secondPreview.getByRole("link", { name: "View 1506 Juniper Ridge Lane from map", exact: true }).click();
  await expect(page).toHaveURL(/\/homes\/ha-02$/);
  await page.goto("/?mode=rent");
  await page.getByRole("button", { name: "2216 Laurel Avenue, $2,800 per month", exact: true }).focus();
  await expect(page.getByRole("article", { name: "Preview of 2216 Laurel Avenue", exact: true })).toContainText("$2,800/mo");
  await page.getByRole("button", { name: "For sale", exact: true }).click();
  await expect(page.locator(".map-property-preview")).toHaveCount(0);
});

test("map prices stay anchored to property coordinates when zooming", async ({ page }) => {
  const homes = listings.filter(listing => listing.mode === "buy");
  const expectAnchored = async (center: [number, number], zoom: number, visibleHomes = homes) => {
    await expect.poll(() => page.evaluate(({ center, zoom, homes }) => {
      const canvas = document.querySelector(".maplibregl-canvas")?.getBoundingClientRect();
      if (!canvas) return Number.MAX_SAFE_INTEGER;
      const worldSize = 512 * 2 ** zoom;
      const project = (lng: number, lat: number) => ({
        x: (lng + 180) / 360 * worldSize,
        y: (0.5 - Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) / (2 * Math.PI)) * worldSize,
      });
      const origin = project(center[0], center[1]);
      const markers = Array.from(document.querySelectorAll(".map-price"));
      return Math.max(...homes.map(home => {
        const marker = markers.find(el => el.getAttribute("aria-label")?.startsWith(`${home.address}, $`));
        if (!marker) return Number.MAX_SAFE_INTEGER;
        const box = marker.getBoundingClientRect();
        const point = project(home.lng, home.lat);
        return Math.hypot(
          box.left + box.width / 2 - (canvas.left + canvas.width / 2 + point.x - origin.x),
          box.bottom - (canvas.top + canvas.height / 2 + point.y - origin.y),
        );
      }));
    }, { center, zoom, homes: visibleHomes }), { message: "Marker anchors must match geographic map projections" }).toBeLessThan(1.5);
  };
  await page.goto("/");
  await expect(page.locator(".map-price")).toHaveCount(homes.length);
  await expectAnchored([-97.744, 30.284], 11.6);
  for (const [control, zoom] of [["in", 12.6], ["out", 11.6], ["out", 10.6], ["in", 11.6]] as const) {
    await page.locator(`.maplibregl-ctrl-zoom-${control}`).click();
    await expectAnchored([-97.744, 30.284], zoom);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Explore map", exact: true }).click();
  await expectAnchored([-97.744, 30.284], 11.6);
  await page.locator(".maplibregl-ctrl-zoom-in").click();
  await expectAnchored([-97.744, 30.284], 12.6);
  await page.goto("/homes/ha-01");
  await expect(page.locator(".map-price")).toHaveCount(1);
  await expectAnchored([homes[0].lng, homes[0].lat], 14, [homes[0]]);
  await page.locator(".maplibregl-ctrl-zoom-out").click();
  await expectAnchored([homes[0].lng, homes[0].lat], 13, [homes[0]]);
});

test("search, filters, map markers, URL persistence and rental costs", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /Find a place to/ })).toBeVisible();
  await expect(page.locator(".property-card")).toHaveCount(12);
  await expect(page.locator(".map-price")).toHaveCount(12);
  await page.getByRole("button", { name: "Price", exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByLabel("Maximum price").fill("600000");
  await modal.getByRole("button", { name: "Show homes" }).click();
  await expect(page).toHaveURL(/max=600000/);
  await expect(page.locator(".property-card")).toHaveCount(4);
  await page.reload();
  await expect(page.locator(".property-card")).toHaveCount(4);
  await page.getByRole("button", { name: "For rent", exact: true }).click();
  await expect(page.locator(".property-card")).toHaveCount(6);
  await page.locator(".card-address").first().click();
  await expect(page.getByRole("heading", { name: "A clearer look at costs" })).toBeVisible();
  await expect(page.locator(".rental-cost-box")).toContainText("not an all-in total");
});

test("account, favorite persistence, saved search, and account deletion", async ({ page }) => {
  const email = `buyer-${randomUUID()}@example.test`;
  const password = `Demo-${randomUUID()}`;
  await page.goto("/?mode=buy");
  await page.getByRole("button", { name: "Save 2408 Willow Creek Drive", exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByRole("button", { name: "Create an account" }).click();
  await modal.getByLabel("Your name").fill("Demo Buyer");
  await modal.getByLabel("Email address").fill(email);
  await modal.getByLabel("Password", { exact: true }).fill(password);
  await modal.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(modal).not.toBeVisible();
  await expect(page.getByRole("button", { name: "Unsave 2408 Willow Creek Drive" })).toHaveAttribute("aria-pressed", "true");
  expect((await page.request.get("/api/workspace")).status()).toBe(403);
  await page.reload();
  await expect(page.getByRole("button", { name: "Unsave 2408 Willow Creek Drive" })).toBeVisible();
  await page.getByRole("button", { name: "Save search", exact: true }).click();
  await modal.getByLabel("Search name").fill("My Austin possibilities");
  await modal.getByRole("button", { name: "Save my search" }).click();
  await expect(modal).not.toBeVisible();
  await page.getByRole("link", { name: /Saved homes/ }).click();
  await expect(page.locator(".property-card")).toHaveCount(1);
  await page.getByRole("button", { name: /Saved searches/ }).click();
  await expect(page.getByRole("link", { name: "My Austin possibilities" })).toBeVisible();
  await page.getByRole("button", { name: "Delete account", exact: true }).click();
  await modal.getByLabel("Confirm your password").fill(password);
  await modal.getByRole("button", { name: "Permanently delete account" }).click();
  await expect(page.getByRole("heading", { name: "Make room for your favorites." })).toBeVisible();
});

test("tour requests persist, retries are idempotent and partner access is protected", async ({ page, request }) => {
  await page.goto("/homes/ha-01");
  await page.getByLabel("Preferred date").fill(new Date(Date.now() + 86400000).toISOString().slice(0, 10));
  await page.getByLabel("Your name", { exact: true }).fill("Demo Visitor");
  await page.getByLabel("Email address", { exact: true }).fill(`visitor-${randomUUID()}@example.test`);
  await page.getByLabel(/I understand this demo/).check();
  await page.getByRole("button", { name: "Request a demo tour", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Request saved." })).toBeVisible();
  await expect(page.locator(".inquiry-receipt")).toContainText("No agent has been contacted");
  expect((await request.get("/api/workspace")).status()).toBe(403);
  const headers = { origin: "http://127.0.0.1:3100", "idempotency-key": randomUUID() };
  const data = { listingId: "ha-01", name: "Retry test", email: `retry-${randomUUID()}@example.test`, message: "Testing a durable demo inquiry.", kind: "contact", acknowledged: true };
  const first = await request.post("/api/inquiries", { headers, data });
  expect(first.status()).toBe(202);
  const second = await request.post("/api/inquiries", { headers, data });
  expect(await second.json()).toEqual(await first.json());
  const concurrent = await Promise.all(Array.from({ length: 3 }, () => request.post("/api/inquiries", { headers, data })));
  for (const result of concurrent) {
    expect(result.status()).toBe(202);
    expect(await result.json()).toEqual(await first.json());
  }
  expect((await request.post("/api/inquiries", { headers, data: { ...data, name: "Changed name" } })).status()).toBe(409);
  expect((await request.post("/api/inquiries", { headers: { ...headers, origin: "https://other.example" }, data })).status()).toBe(403);
  expect((await request.post("/api/inquiries", { headers, data: { ...data, kind: "tour", tourDate: "2027-02-31" } })).status()).toBe(400);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const modal = page.getByRole("dialog");
  await modal.getByLabel("Email address").fill("partner@example.test");
  await modal.getByLabel("Password", { exact: true }).fill(process.env.HOMEATLAS_TEST_PASSWORD!);
  await modal.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await expect(page.locator(".lead-card").filter({ hasText: "Demo Visitor" })).toBeVisible();
  const lead = page.locator(".lead-card").filter({ hasText: "Demo Visitor" });
  await lead.getByLabel("Follow-up status").selectOption("contacted");
  await expect(lead.locator(".lead-status")).toHaveText("contacted");
  await page.reload();
  await expect(lead.locator(".lead-status")).toHaveText("contacted");
});

test("empty, malformed, missing pages and mobile layout behave honestly", async ({ page }) => {
  await page.goto("/?q=Seattle");
  await expect(page.getByRole("heading", { name: "A little more room to look." })).toBeVisible();
  await page.goto("/?min=nope");
  await expect(page.locator(".form-error")).toContainText("invalid");
  await page.goto("/homes/not-a-property");
  await expect(page.getByRole("heading", { name: "This place is off the map." })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole("button", { name: "Explore map", exact: true }).click();
  await expect(page.locator(".map-panel")).toBeVisible();
  await page.getByRole("button", { name: "Show 12 homes" }).click();
  await expect(page.locator(".property-card").first()).toBeVisible();
  await page.locator(".card-address").first().click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.locator(".detail-mobile-cta")).toBeVisible();
});
