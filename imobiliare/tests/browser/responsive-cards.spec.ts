import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import type { Listing } from "../../src/lib/types";

test("discovery and personal homepage retain two readable card columns on small screens", async ({ page }) => {
  const password = `Cards-${randomUUID()}`;
  const headers = { origin: "http://127.0.0.1:3100" };
  await page.goto("/?mode=buy&q=");
  const verifyCards = async () => {
    const cards = page.locator(".property-grid .property-card");
    await expect(cards.nth(1)).toBeVisible();
    for (const width of [320, 375, 480, 600, 768, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(async () => {
        const first = await cards.nth(0).boundingBox(), second = await cards.nth(1).boundingBox();
        return !!first && !!second && Math.abs(first.y - second.y) < 1 && second.x > first.x;
      }).toBe(true);
      const overflow = await page.evaluate(() => ({
        width: innerWidth, actual: document.documentElement.scrollWidth,
        elements: [...document.querySelectorAll("body *")].filter(element => element.getBoundingClientRect().right > innerWidth + 1).slice(0, 8).map(element => element.className),
      }));
      expect(overflow.actual, JSON.stringify(overflow)).toBeLessThanOrEqual(width);
      expect(await cards.evaluateAll(elements => elements.every(card => {
        const price = card.querySelector(".card-price")!;
        return card.scrollWidth <= card.clientWidth && price.getBoundingClientRect().right <= card.getBoundingClientRect().right;
      }))).toBe(true);
    }
  };
  await verifyCards();
  const signup = await page.request.post("/api/auth", { headers, data: {
    action: "signup", name: "Compact Cards", email: `${randomUUID()}@example.test`, password,
  } });
  expect(signup.status()).toBe(200);
  try {
    await page.goto("/");
    await expect(page.locator(".dashboard-recommendations")).toBeVisible();
    await verifyCards();
  } finally {
    expect((await page.request.delete("/api/account", { headers, data: { password } })).status()).toBe(200);
  }
});

test("area and construction year stay in the filter panel and work without selecting a property type", async ({ page }) => {
  const romanian = process.env.HOMEATLAS_TEST_MARKET === "ro";
  await page.goto("/?mode=buy&q=");
  await expect(page.getByRole("button", { name: romanian ? "Camere" : "Bedrooms", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Rooms & baths|Beds & baths|Camere și băi/ })).toHaveCount(0);
  await expect(page.locator(".search-toolbar").getByRole("button", { name: /Suprafață și an|Area & year|Suprafața terenului|Land area/ })).toHaveCount(0);
  const { listings }: { listings: Listing[] } = await (await page.request.get("/api/listings")).json();
  const building = listings.find(listing => listing.mode === "buy" && "yearBuilt" in listing.details && listing.details.yearBuilt !== null)!;
  if (!("usableAreaSqm" in building.details) || building.details.usableAreaSqm === null || building.details.yearBuilt === null) throw new Error("Missing building fixture");
  const areaMin = building.details.usableAreaSqm * .9, areaMax = building.details.usableAreaSqm * 1.1;
  const year = building.details.yearBuilt;
  await page.setViewportSize({ width: 375, height: 900 });
  await page.getByRole("button", { name: romanian ? "Filtre" : "Filters", exact: true }).click();
  const modal = page.getByRole("dialog");
  const display = (area: number) => String(area / (romanian ? 1 : .09290304));
  await modal.locator('[name="min.usableAreaSqm"]').fill(display(areaMin));
  await modal.locator('[name="max.usableAreaSqm"]').fill(display(areaMax));
  await modal.locator('[name="min.yearBuilt"]').fill(String(year));
  await modal.locator('[name="max.yearBuilt"]').fill(String(year));
  await modal.locator('button.button.primary').click();
  await expect(page).toHaveURL(/min\.yearBuilt=/);
  expect(new URL(page.url()).searchParams.has("type")).toBe(false);
  const expected = listings.filter(listing => listing.mode === "buy" && "usableAreaSqm" in listing.details &&
    listing.details.usableAreaSqm !== null && listing.details.usableAreaSqm >= areaMin && listing.details.usableAreaSqm <= areaMax && listing.details.yearBuilt === year);
  expect(expected.length).toBeGreaterThan(0);
  await expect(page.locator(".property-grid .property-card")).toHaveCount(expected.length);
  await page.reload();
  await expect(page.locator(".property-grid .property-card")).toHaveCount(expected.length);
  await page.getByRole("button", { name: romanian ? "Filtre" : "Filters", exact: true }).click();
  await expect(modal.locator('[name="min.yearBuilt"]')).toHaveValue(String(year));
  expect(await modal.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test("land filters hide residential controls and clear them when switching property type", async ({ page }) => {
  const romanian = process.env.HOMEATLAS_TEST_MARKET === "ro";
  const rooms = romanian ? "rooms" : "bedrooms";
  const roomsLabel = romanian ? "Camere" : "Bedrooms";
  await page.goto(`/?mode=rent&q=&${rooms}=3&bathrooms=2&pets=true`);
  await page.getByRole("button", { name: romanian ? "Filtre" : "Filters", exact: true }).click();
  const modal = page.getByRole("dialog");
  await expect(modal.locator(`[name="${rooms}"]`)).toHaveValue("3");
  await expect(modal.locator('[name="bathrooms"]')).toHaveValue("2");
  await modal.getByRole("button", { name: romanian ? "Teren" : "Land", exact: true }).click();
  await expect(modal.locator('[name="rooms"], [name="bedrooms"], [name="bathrooms"], [name="pets"], [name="min.yearBuilt"]')).toHaveCount(0);
  await expect(modal.locator('[name="min.areaSqm"]')).toBeVisible();
  await modal.locator('button.button.primary').click();
  await expect(page).toHaveURL(/type=Land/);
  const query = new URL(page.url()).searchParams;
  for (const key of ["rooms", "bedrooms", "bathrooms", "pets"]) expect(query.has(key)).toBe(false);
  await page.reload();
  await expect(page.getByRole("button", { name: roomsLabel, exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 900 });
  await page.locator(".search-toolbar").getByRole("button", { name: romanian ? "Filtre" : "Filters", exact: true }).click();
  await expect(modal.locator('[name="rooms"], [name="bedrooms"], [name="bathrooms"], [name="pets"]')).toHaveCount(0);
  await modal.getByRole("button", { name: romanian ? "Casă" : "House", exact: true }).click();
  await expect(modal.locator(`[name="${rooms}"]`)).toBeVisible();
  await expect(modal.locator('[name="bathrooms"]')).toBeVisible();
  await expect(modal.locator('[name="pets"]')).toBeVisible();
});

test("toolbar property type is a standalone dropdown with compatible filters on desktop and mobile", async ({ page }) => {
  const romanian = process.env.HOMEATLAS_TEST_MARKET === "ro";
  const rooms = romanian ? "rooms" : "bedrooms";
  const roomsLabel = romanian ? "Camere" : "Bedrooms";
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/?mode=rent&q=&min=100&${rooms}=3&bathrooms=2&pets=true&min.yearBuilt=2000`);
    const type = page.locator(".search-toolbar select.home-type-filter");
    const modal = page.getByRole("dialog");
    await expect(type).toBeVisible();
    await expect(type).toHaveAccessibleName(romanian ? "Tipul proprietății" : "Home type");
    await expect(page.locator(".search-toolbar .filter-button").first()).toHaveClass(/home-type-filter/);
    await type.selectOption("Office");
    await expect(page).toHaveURL(/type=Office/);
    await expect(modal).toHaveCount(0);
    let query = new URL(page.url()).searchParams;
    expect(query.get("min")).toBe("100");
    expect(query.get("min.yearBuilt")).toBe("2000");
    expect(query.get("bathrooms")).toBe("2");
    for (const key of ["rooms", "bedrooms", "pets"]) expect(query.has(key)).toBe(false);
    await expect(page.getByRole("button", { name: roomsLabel, exact: true })).toHaveCount(0);
    await type.selectOption("Land");
    await expect(page).toHaveURL(/type=Land/);
    await expect(modal).toHaveCount(0);
    query = new URL(page.url()).searchParams;
    for (const key of ["bathrooms", "min.yearBuilt"]) expect(query.has(key)).toBe(false);
    expect(query.get("min")).toBe("100");
    await page.getByRole("button", { name: romanian ? "Filtre" : "Filters", exact: true }).click();
    await expect(modal.locator('[name="min.areaSqm"]')).toBeVisible();
    await expect(modal.locator('[name="rooms"], [name="bedrooms"], [name="bathrooms"], [name="pets"], [name="min.yearBuilt"]')).toHaveCount(0);
    await modal.locator('[name="min.areaSqm"]').fill("500");
    await modal.locator('button.button.primary').click();
    await expect(page).toHaveURL(/min\.areaSqm=/);
    await type.selectOption("House");
    await expect(page).toHaveURL(/type=House/);
    expect(new URL(page.url()).searchParams.has("min.areaSqm")).toBe(false);
    await expect(page.getByRole("button", { name: roomsLabel, exact: true })).toHaveCount(0);
    await page.reload();
    await expect(type).toHaveValue("House");
    await page.getByRole("button", { name: romanian ? "Filtre" : "Filters", exact: true }).click();
    await expect(modal.locator("form h3").first()).toHaveText(romanian ? "Tipul proprietății" : "Home type");
    await expect(modal.locator(`[name="${rooms}"]`)).toBeVisible();
    await expect(modal.locator('[name="bathrooms"]')).toBeVisible();
    await expect(modal.locator('[name="pets"]')).toBeVisible();
  }
});

test("save search explains its purpose on hover and keyboard focus", async ({ page }) => {
  const romanian = process.env.HOMEATLAS_TEST_MARKET === "ro";
  await page.goto("/?mode=buy&q=");
  const save = page.getByRole("button", { name: romanian ? "Salvează căutarea" : "Save search", exact: true });
  const tooltip = page.locator("#save-search-tooltip");
  await expect(tooltip).toBeHidden();
  await save.hover();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveText(romanian
    ? "Salvează locația și filtrele în cont pentru a relua căutarea mai târziu, fără să le configurezi din nou."
    : "Save your location and filters to your account so you can repeat this search later without setting them up again.");
  await tooltip.hover();
  await expect(tooltip).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(tooltip).toBeHidden();
  await save.focus();
  await expect(tooltip).toBeVisible();
  await save.press("Escape");
  await expect(tooltip).toBeHidden();
  await page.setViewportSize({ width: 320, height: 900 });
  await save.blur();
  await save.focus();
  await expect(tooltip).toBeVisible();
  const bounds = await tooltip.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
});

test("home plot size is explicit on cards and details and has its own primary range filter", async ({ page }) => {
  const romanian = process.env.HOMEATLAS_TEST_MARKET === "ro";
  const { listings }: { listings: Listing[] } = await (await page.request.get("/api/listings")).json();
  const home = listings.find(listing => listing.type === "House" && listing.mode === "buy");
  if (!home || home.type !== "House") throw new Error("Missing house fixture");
  const plot = home.details.plotAreaSqm;
  if (plot === null) throw new Error("Missing plot-area fixture");
  const display = (area: number) => area / (romanian ? 1 : .09290304);
  const formattedPlot = `${display(plot).toLocaleString(romanian ? "ro-RO" : "en-US", { maximumFractionDigits: 2 })} ${romanian ? "m²" : "sqft"}`;
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto("/?mode=buy&q=&type=House");
  const card = page.locator(`#card-${home.id}`);
  await expect(card.locator(".card-plot-area")).toHaveText(`${romanian ? "Suprafață teren" : "Plot area"}: ${formattedPlot}`);
  const plotBox = await card.locator(".card-plot-area").boundingBox(), cardBox = await card.boundingBox();
  expect(plotBox!.x + plotBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
  await page.getByRole("button", { name: romanian ? "Filtre" : "Filters", exact: true }).click();
  const modal = page.getByRole("dialog");
  await expect(modal.locator('[name="min.plotAreaSqm"]')).toBeVisible();
  await expect(modal.locator('.property-advanced [name="min.plotAreaSqm"]')).toHaveCount(0);
  await expect(modal.locator('[name="min.usableAreaSqm"]')).toBeVisible();
  await modal.locator('[name="min.plotAreaSqm"]').fill(String(display(plot * .9)));
  await modal.locator('[name="max.plotAreaSqm"]').fill(String(display(plot * 1.1)));
  await modal.locator('button.button.primary').click();
  await expect(page).toHaveURL(/min\.plotAreaSqm=/);
  const query = new URL(page.url()).searchParams;
  expect(Number(query.get("min.plotAreaSqm"))).toBeCloseTo(plot * .9);
  expect(Number(query.get("max.plotAreaSqm"))).toBeCloseTo(plot * 1.1);
  const expected = listings.filter(listing => listing.type === "House" && listing.mode === "buy" &&
    listing.details.plotAreaSqm !== null && listing.details.plotAreaSqm >= plot * .9 && listing.details.plotAreaSqm <= plot * 1.1);
  await expect(page.locator(".property-grid .property-card")).toHaveCount(expected.length);
  await page.reload();
  await page.getByRole("button", { name: romanian ? "Filtre" : "Filters", exact: true }).click();
  await expect(modal.locator('[name="min.plotAreaSqm"]')).toHaveValue(String(Number(display(plot * .9).toFixed(8))));
  await page.goto(`/homes/${home.id}`);
  await expect(page.locator(".detail-plot-area")).toContainText(formattedPlot);
  await expect(page.locator(".detail-plot-area")).toContainText(romanian ? "Suprafață teren" : "Plot area");
  await expect(page.locator(".detail-facts")).toContainText(romanian ? "Suprafață interioară" : "Interior area");
});
