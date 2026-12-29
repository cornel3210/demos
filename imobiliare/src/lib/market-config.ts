import { marketSettings } from "./market";

export function marketConfig() {
  const market = process.env.HOMEATLAS_MARKET || "us";
  if (market !== "us" && market !== "ro") throw new Error("HOMEATLAS_MARKET must be us or ro.");
  return marketSettings[market];
}
