import { cookies } from "next/headers";
import { marketConfig } from "./market-config";
import { localize, type Language } from "./market";

export async function serverLanguage(): Promise<Language> {
  const config = marketConfig();
  const preference = (await cookies()).get("homeatlas_language")?.value;
  return config.market === "ro" && (preference === "en" || preference === "ro") ? preference : config.language;
}
export async function serverText(text: string) {
  return localize(text, marketConfig().market, await serverLanguage());
}
export async function localizedMetadata(title: string) {
  return { title: await serverText(title) };
}
