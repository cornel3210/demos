import { z } from "zod";

export const mediaUrlSchema = z.string().regex(/^\/api\/media\/[0-9a-f-]{36}$/, "Choose an uploaded image.");
const optionalAmount = z.number().finite().min(0).max(1000000000).nullable().default(null);
export const profileDetailsSchema = z.object({
  avatarUrl: z.union([z.literal(""), mediaUrlSchema]).default(""),
  headline: z.string().trim().max(120).default(""),
  website: z.union([z.literal(""), z.url({ protocol: /^https?$/ }).max(250)]).default(""),
  languages: z.string().trim().max(120).default(""),
  contactPreference: z.enum(["in-app", "email", "phone"]).default("in-app"),
  lookingFor: z.enum(["exploring", "buy", "rent", "sell", "let"]).default("exploring"),
  preferredAreas: z.string().trim().max(250).default(""),
  budgetMin: optionalAmount, budgetMax: optionalAmount,
  budgetCurrency: z.enum(["USD", "EUR"]).default("USD"),
  moveDate: z.union([z.literal(""), z.iso.date()]).default(""),
  preferredBeds: z.number().int().min(0).max(20).nullable().default(null),
  company: z.string().trim().max(120).default(""),
  licenseNumber: z.string().trim().max(80).default(""),
  licenseRegion: z.string().trim().max(80).default(""),
  serviceAreas: z.string().trim().max(250).default(""),
  specialties: z.string().trim().max(250).default(""),
  yearsExperience: z.number().int().min(0).max(80).nullable().default(null),
});
export const profileSchema = profileDetailsSchema.extend({
  name: z.string().trim().min(2).max(80),
  phone: z.string().trim().max(30).default(""),
  location: z.string().trim().max(120).default(""),
  bio: z.string().trim().max(1000).default(""),
}).refine(p => p.budgetMin === null || p.budgetMax === null || p.budgetMin <= p.budgetMax, {
  message: "Minimum budget cannot exceed maximum budget.", path: ["budgetMin"],
});
export const emptyProfile = profileSchema.parse({ name: "New profile" });
