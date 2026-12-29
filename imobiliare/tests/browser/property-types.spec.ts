import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";

const romanian = process.env.HOMEATLAS_TEST_MARKET === "ro";
const headers = { origin: "http://127.0.0.1:3100" };
for (const type of ["Studio", "Office", "Commercial", "Industrial"] as const) {
  test(`${type} posting, editing, type-specific filters and mobile layout`, async ({ page }) => {
    const account = { name: "Property Type Owner", email: `${randomUUID()}@example.test`, password: `Test-${randomUUID()}` };
    expect((await page.request.post("/api/auth", { headers, data: { action: "signup", ...account } })).status()).toBe(200);
    const address = `100 Schema ${randomUUID().slice(0, 8)} Street`;
    try {
      await page.goto("/post");
      if (romanian) await page.locator(".language-switch select").selectOption("en");
      await page.getByRole("combobox", { name: "Home type", exact: true }).selectOption(type);
      await page.locator('[name="price"]').fill("125000");
      await page.getByLabel("Street address", { exact: true }).fill(address);
      await page.getByLabel(romanian ? "Locality / county" : "City and state").fill(romanian ? "București" : "Austin, TX");
      await page.getByLabel(romanian ? "Postal code" : "ZIP code").fill(romanian ? "032451" : "78704");
      await page.locator('[name="details.usableAreaSqm"]').fill(romanian ? "100" : "1076.39104167");
      await page.getByLabel("Bathrooms", { exact: true }).fill("1");
      if (type === "Studio") {
        const label = romanian ? "Rooms" : "Bedrooms";
        await expect(page.getByLabel(label, { exact: true })).toHaveValue(romanian ? "1" : "0");
        await page.getByLabel(label, { exact: true }).fill("2");
        await page.getByRole("combobox", { name: "Home type", exact: true }).selectOption("Office");
        await expect(page.getByLabel(label, { exact: true })).toHaveCount(0);
        await page.getByRole("combobox", { name: "Home type", exact: true }).selectOption("Studio");
        await expect(page.getByLabel(label, { exact: true })).toHaveValue("2");
      } else {
        await expect(page.getByLabel(romanian ? "Rooms" : "Bedrooms", { exact: true })).toHaveCount(0);
      }
      if (type === "Industrial") {
        await page.getByRole("combobox", { name: "Industrial subtype", exact: true }).selectOption("warehouse");
        await page.locator('[name="details.clearHeightM"]').fill(romanian ? "8" : "26.24671916");
        await page.getByLabel("Loading docks", { exact: true }).fill("2");
      }
      await page.getByText("More property details", { exact: true }).click();
      if (type === "Office") {
        await page.getByRole("combobox", { name: "Office class", exact: true }).selectOption("A");
        await page.getByLabel("Workstations", { exact: true }).fill("12");
      }
      if (type === "Commercial") {
        await page.getByRole("combobox", { name: "Street entrance", exact: true }).selectOption("yes");
        await page.getByLabel("Declared permitted activity", { exact: true }).fill("Coffee shop");
      }
      if (romanian) {
        await page.getByLabel("TVA treatment").selectOption("included");
        await page.getByLabel("TVA rate (%)").fill("21");
      }
      await page.getByLabel("Description", { exact: true }).fill("An original fictional property used to verify type-specific publishing and search.");
      await page.getByLabel("Latitude", { exact: true }).fill(romanian ? "44.42" : "30.25");
      await page.getByLabel("Longitude", { exact: true }).fill(romanian ? "26.16" : "-97.77");
      const image = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 600; canvas.height = 400;
        canvas.getContext("2d")!.fillRect(0, 0, 600, 400);
        return canvas.toDataURL("image/png").split(",")[1];
      });
      await page.locator('input[type="file"]').setInputFiles({ name: "test.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") });
      await expect(page.locator(".photo-picker img")).toHaveCount(1);
      await page.locator('[name="confirmed"]').check();
      await page.getByRole("button", { name: "Publish property", exact: true }).click();
      await expect(page).toHaveURL(/\/homes\/[0-9a-f-]{36}$/);
      const id = page.url().split("/").at(-1)!;
      const original = (await (await page.request.get(`/api/my-listings/${id}`)).json()).listing;
      expect(original.schemaVersion).toBe(2);
      expect(original.details.usableAreaSqm).toBeCloseTo(100);
      if (romanian) expect(original.terms.vat).toEqual({ status: "included", rate: 21 });
      await page.getByRole("link", { name: "Edit posting", exact: true }).first().click();
      await expect(page.getByRole("combobox", { name: "Home type", exact: true })).toHaveValue(type);
      await page.locator('[name="price"]').fill("126000");
      await page.locator('[name="confirmed"]').check();
      await page.getByRole("button", { name: "Save property", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/homes/${id}$`));
      const edited = (await (await page.request.get(`/api/my-listings/${id}`)).json()).listing;
      expect(edited.details).toEqual(original.details);
      await page.goto(`/?mode=buy&q=${encodeURIComponent(address)}`);
      await page.getByRole("button", { name: "Filters", exact: true }).click();
      const modal = page.getByRole("dialog");
      await modal.getByRole("button", { name: type, exact: true }).click();
      await modal.locator('[name="min.usableAreaSqm"]').fill(romanian ? "90" : "968");
      if (type === "Office") await modal.getByRole("combobox", { name: "Office class", exact: true }).selectOption("A");
      if (type === "Commercial") await modal.getByLabel("Declared permitted activity", { exact: true }).fill("coffee");
      if (type === "Industrial") {
        await modal.getByRole("combobox", { name: "Industrial subtype", exact: true }).selectOption("warehouse");
        await modal.locator('[name="min.clearHeightM"]').fill(romanian ? "7" : "23");
      }
      if (romanian) await modal.getByLabel("TVA treatment").selectOption("included");
      await modal.getByRole("button", { name: "Show homes", exact: true }).click();
      await expect(page).toHaveURL(/min\.usableAreaSqm=/);
      await expect(page.locator(".property-card")).toHaveCount(1);
      await page.reload();
      await expect(page.locator(".property-card")).toHaveCount(1);
      const query = new URL(page.url()).search.slice(1);
      const saved = await page.request.post("/api/saved-searches", { headers, data: { name: `${type} details`, query } });
      expect(saved.status()).toBe(201);
      expect(new URLSearchParams((await saved.json()).search.query).get("min.usableAreaSqm")).toBeTruthy();
      await page.setViewportSize({ width: 320, height: 844 });
      await page.getByRole("button", { name: "Filters", exact: true }).click();
      expect(await modal.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await modal.locator('[name="min.usableAreaSqm"]').fill("100000");
      await modal.getByRole("button", { name: "Show homes", exact: true }).click();
      await expect(page.locator(".property-card")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.goto(`/my-listings/${id}/edit`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally {
      expect((await page.request.delete("/api/account", { headers, data: { password: account.password } })).status()).toBe(200);
    }
  });
}
