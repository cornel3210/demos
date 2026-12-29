import { z } from "zod";
import { propertyIdSchema } from "./property-schema";

export const returnToSchema = z.string().max(2000).refine(value => {
  if (!value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u0020]/.test(value)) return false;
  const url = new URL(value, "https://homeatlas.invalid");
  return url.origin === "https://homeatlas.invalid" &&
    /^\/(?:|saved|about|privacy|admin|workspace|post|profile|messages(?:\/[a-f0-9-]+)?|my-listings(?:\/[a-f0-9-]+\/edit)?|homes\/(?:ha-\d+|[a-f0-9-]+))$/.test(url.pathname);
}, "Invalid return destination.");
export const externalStartSchema = z.object({
  intent: z.enum(["login", "signup", "delete"]), returnTo: returnToSchema.default("/"),
  favoriteId: propertyIdSchema.optional(), confirmed: z.literal(true).optional(),
}).strict().refine(value => value.intent !== "delete" || (value.confirmed === true && !value.favoriteId), "Confirm account deletion.");
