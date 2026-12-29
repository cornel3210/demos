import { loadEnvConfig } from "@next/env";
import { importLocalPhotos } from "../src/lib/media-import";

async function main() {
  loadEnvConfig(process.cwd());
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--from") throw new Error("Usage: npm run photos:import-blob -- --from <local photo root>");
  const count = await importLocalPhotos(args[1]);
  console.log(`Verified ${count} photos in Blob storage. Source files and database unchanged.`);
}
void main().catch(error => {
  console.error("Photo import failed:", error instanceof Error ? error.message : "Unknown failure");
  process.exitCode = 1;
});
