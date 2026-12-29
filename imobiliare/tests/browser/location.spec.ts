import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { GEOJS_URL, geojsLocation, LOCATION_COOKIE } from "../../src/lib/discovery-location";
import { listings, romanianListings } from "../../src/lib/listings";
import { filtersForMarket, searchListings } from "../../src/lib/search";

const market = process.env.HOMEATLAS_TEST_MARKET === "ro" ? "ro" : "us";
const inventory = market === "ro" ? romanianListings : listings;
const city = market === "ro" ? "Mogosoaia" : "Austin";
const profileCity = market === "ro" ? "București" : "Mueller";
const payload = { city, region: market === "ro" ? "Ilfov" : "Texas", country_code: market === "ro" ? "RO" : "US", ip: "192.0.2.1" };
const headers = { origin: "http://127.0.0.1:3100" };
const input = ".location-search input:visible";
const count = (q: string) => searchListings(inventory, { ...filtersForMarket(market), q }).length;

test.skip(process.env.HOMEATLAS_TEST_GEOLOCATION !== "geojs", "Run with HOMEATLAS_TEST_GEOLOCATION=geojs; all GeoJS requests are mocked.");

test("detects locality, localizes the notice and reuses the cookie in a new browser session", async ({ page, context, browser }) => {
  let requests = 0;
  await page.route(GEOJS_URL, route => { requests++; return route.fulfill({ json: payload }); });
  await page.goto("/");
  await expect(page.locator(input)).toHaveValue(city);
  await expect(page.locator(".property-card")).toHaveCount(count(city));
  await expect(page.getByTestId("discovery-location")).toContainText(market === "ro" ? "Locație aproximativă" : "Approximate IP location");
  expect(requests).toBe(1);
  const remembered = (await context.cookies()).find(cookie => cookie.name === LOCATION_COOKIE)!;
  expect(remembered.expires).toBeGreaterThan(Date.now() / 1000 + 29 * 86400);
  expect(remembered.sameSite).toBe("Lax");
  expect(decodeURIComponent(remembered.value)).not.toContain("192.0.2.1");
  const next = await browser.newContext({ baseURL: headers.origin, storageState: { cookies: [remembered], origins: [] } });
  try {
    await next.route(GEOJS_URL, route => { requests++; return route.abort(); });
    const returning = await next.newPage();
    await returning.goto("/");
    await expect(returning.locator(input)).toHaveValue(city);
    await expect(returning.locator(".property-card")).toHaveCount(count(city));
    await expect(returning.getByTestId("discovery-location")).toContainText(city);
    expect(requests).toBe(1);
    for (const width of [320, 1280]) {
      await returning.setViewportSize({ width, height: 850 });
      expect(await returning.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
  } finally { await next.close(); }
});

test("profile location overrides remembered location while preserving the personal dashboard", async ({ page, context }) => {
  let requests = 0;
  await page.route(GEOJS_URL, route => { requests++; return route.fulfill({ json: payload }); });
  const remembered = geojsLocation(payload, market);
  await context.addCookies([{ name: LOCATION_COOKIE, value: encodeURIComponent(JSON.stringify(remembered)), url: headers.origin }]);
  const credentials = { name: "Location Test", email: `${randomUUID()}@example.test`, password: `Test-${randomUUID()}` };
  expect((await page.request.post("/api/auth", { headers, data: { action: "signup", ...credentials } })).status()).toBe(200);
  try {
    expect((await page.request.patch("/api/profile", { headers, data: { location: profileCity } })).status()).toBe(200);
    await page.goto("/");
    await expect(page.locator(".dashboard-layout")).toBeVisible();
    await expect(page.locator(".dashboard-recommendations .property-card")).toHaveCount(Math.min(6, count(profileCity)));
    await expect(page.getByTestId("discovery-location")).toContainText(profileCity);
    await page.goto("/?mode=buy");
    await expect(page.locator(input)).toHaveValue(profileCity);
    await expect(page.locator(".property-card")).toHaveCount(count(profileCity));
    const after = (await context.cookies()).find(cookie => cookie.name === LOCATION_COOKIE)!;
    expect(after.value).toBe(encodeURIComponent(JSON.stringify(remembered)));
    expect(requests).toBe(0);
  } finally {
    expect((await page.request.delete("/api/account", { headers, data: { password: credentials.password } })).status()).toBe(200);
  }
});

test("explicit location, empty query and map bounds are never replaced by automatic defaults", async ({ page, context }) => {
  let requests = 0;
  await page.route(GEOJS_URL, route => { requests++; return route.fulfill({ json: payload }); });
  const remembered = geojsLocation(payload, market);
  await context.addCookies([{ name: LOCATION_COOKIE, value: encodeURIComponent(JSON.stringify(remembered)), url: headers.origin }]);
  await page.goto(`/?mode=buy&q=${encodeURIComponent(profileCity)}&type=Land`);
  await expect(page.locator(input)).toHaveValue(profileCity);
  await expect(page.getByTestId("discovery-location")).toHaveCount(0);
  await page.goto("/?mode=buy&q=");
  await expect(page.locator(input)).toHaveValue("");
  await expect(page.locator(".property-card")).toHaveCount(count(""));
  await page.goto("/?mode=buy&bounds=-180,-90,180,90");
  await expect(page.locator(input)).toHaveValue(filtersForMarket(market).q);
  await expect(page.getByTestId("discovery-location")).toHaveCount(0);
  expect(requests).toBe(0);
});

test("failed and incomplete detection show a usable fallback, and retry succeeds", async ({ page }) => {
  let requests = 0;
  await page.route(GEOJS_URL, route => {
    requests++;
    return requests === 1 ? route.fulfill({ status: 503, body: "unavailable" })
      : requests === 2 ? route.fulfill({ json: { country_code: payload.country_code } })
      : route.fulfill({ json: payload });
  });
  await page.goto("/");
  const notice = page.getByTestId("discovery-location");
  await expect(notice).toContainText(market === "ro" ? "nu este disponibilă" : "unavailable");
  await expect(page.locator(".property-card")).toHaveCount(count(filtersForMarket(market).q));
  await notice.getByRole("button").first().click();
  await expect.poll(() => requests).toBe(2);
  await expect(notice).toContainText(market === "ro" ? "nu este disponibilă" : "unavailable");
  await notice.getByRole("button").first().click();
  await expect(page.locator(input)).toHaveValue(city);
  expect(requests).toBe(3);
});

test("out-of-market detection explains the regional fallback without hiding inventory", async ({ page }) => {
  await page.route(GEOJS_URL, route => route.fulfill({ json: { city: "Berlin", country_code: "DE" } }));
  await page.goto("/");
  await expect(page.getByTestId("discovery-location")).toContainText(market === "ro" ? "Nu există încă anunțuri în Berlin" : "No listings in Berlin");
  await expect(page.locator(".property-card")).toHaveCount(count(filtersForMarket(market).q));
  await expect(page.locator(input)).toHaveValue(filtersForMarket(market).q);
});

test("manual input cancels a slow detection, remembers the choice and preserves explicit no-results searches", async ({ page, context }) => {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const request = page.waitForRequest(GEOJS_URL);
  await page.route(GEOJS_URL, async route => { await ready; await route.fulfill({ json: payload }); });
  await page.goto("/");
  await request;
  await page.locator(input).fill(profileCity);
  release();
  await expect(page.locator(input)).toHaveValue(profileCity);
  await page.locator(".search-submit").click();
  await expect(page).toHaveURL(new RegExp(`q=${encodeURIComponent(profileCity).replaceAll("%20", "\\+")}`));
  await expect(page.locator(".property-card")).toHaveCount(count(profileCity));
  const cookie = (await context.cookies()).find(item => item.name === LOCATION_COOKIE)!;
  expect(JSON.parse(decodeURIComponent(cookie.value))).toMatchObject({ city: profileCity, source: "selected" });
  await page.goto("/");
  await expect(page.locator(input)).toHaveValue(profileCity);
  await page.goto("/?mode=buy&q=NoSuchLocality");
  await expect(page.locator(input)).toHaveValue("NoSuchLocality");
  await expect(page.locator(".property-card")).toHaveCount(0);
});

test("a slow service times out without blocking discovery", async ({ page }) => {
  let release!: () => void;
  let complete!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const done = new Promise<void>(resolve => { complete = resolve; });
  await page.route(GEOJS_URL, async route => { await ready; await route.abort(); complete(); });
  try {
    await page.goto("/");
    await expect(page.locator(".property-card")).toHaveCount(count(filtersForMarket(market).q));
    await expect(page.getByTestId("discovery-location")).toContainText(market === "ro" ? "nu este disponibilă" : "unavailable");
  } finally { release(); await done; }
});
