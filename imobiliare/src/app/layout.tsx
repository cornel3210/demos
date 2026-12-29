import type { Metadata } from "next";
import { AppProvider } from "@/components/provider";
import { Header, Footer } from "@/components/header";
import "maplibre-gl/dist/maplibre-gl.css";
import "./globals.css";
import { marketConfig } from "@/lib/market-config";
import { serverLanguage } from "@/lib/market-language";
import { MarketProvider } from "@/components/market-provider";

export async function generateMetadata(): Promise<Metadata> {
  const config = marketConfig();
  const language = await serverLanguage();
  return {
    title: { default: `${config.brand} — ${language === "ro" ? "Proprietăți de vânzare și închiriat" : "A place to make your own"}`, template: `%s | ${config.brand}` },
    description: language === "ro" ? "Explorează anunțuri imobiliare demonstrative din România: apartamente, case și terenuri de vânzare sau închiriat."
      : `Explore the ${config.city} property demo: homes and land for sale and rent.`,
    robots: { index: false, follow: false },
  };
}
export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const config = marketConfig();
  const language = await serverLanguage();
  return <html lang={language} data-scroll-behavior="smooth"><body><MarketProvider market={config.market} initialLanguage={language}><AppProvider><a className="skip-link" href="#main-content">{language === "ro" ? "Sari la conținut" : "Skip to content"}</a><Header /><div id="main-content">{children}</div><Footer /></AppProvider></MarketProvider></body></html>;
}
