export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { authConfig } = await import("./lib/auth-config");
    authConfig();
    const { socialConfig } = await import("./lib/social-config");
    socialConfig();
    const { runtimeConfig } = await import("./lib/runtime-config");
    runtimeConfig();
    const { marketConfig } = await import("./lib/market-config");
    marketConfig();
    const { geolocationEnabled } = await import("./lib/discovery-location");
    geolocationEnabled();
  }
}
