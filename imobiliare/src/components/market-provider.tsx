"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { localize, marketSettings, type Market, type Language } from "@/lib/market";

type ContextValue = {
  market: Market; language: Language; brand: string; city: string;
  setLanguage: (language: Language) => void;
  t: (text: string, values?: Record<string, unknown>) => string;
};
const Context = createContext<ContextValue | null>(null);
export function MarketProvider({ market, initialLanguage, children }: { market: Market; initialLanguage: Language; children: ReactNode }) {
  const [language, updateLanguage] = useState(initialLanguage);
  const router = useRouter();
  const config = marketSettings[market];
  const t = useCallback((text: string, values?: Record<string, unknown>) => localize(text, market, language, values), [market, language]);
  return <Context.Provider value={{
    market, language, brand: config.brand, city: config.city,
    t,
    setLanguage: next => {
      document.cookie = `homeatlas_language=${next}; Path=/; Max-Age=31536000; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
      document.documentElement.lang = next;
      updateLanguage(next);
      router.refresh();
    },
  }}>{children}</Context.Provider>;
}
export function useMarket() {
  const context = useContext(Context);
  if (!context) throw new Error("MarketProvider is missing.");
  return context;
}
export function Localized({ text }: { text: string }) {
  const { t } = useMarket();
  return <>{t(text)}</>;
}
