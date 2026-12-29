import { resolve } from "node:path";
import { authConfig } from "../src/lib/auth-config";
import { runtimeConfig } from "../src/lib/runtime-config";
import { socialConfig } from "../src/lib/social-config";
import { marketConfig } from "../src/lib/market-config";

authConfig();
socialConfig();
runtimeConfig();
marketConfig();
// Standalone Next servers bypass the normal next.config.ts startup hook.
void import(resolve(process.cwd(), "server.js"));
