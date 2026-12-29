import { loadEnvConfig } from "@next/env";
import { samplePhotoSources } from "../src/lib/listings";
import { mediaDirectory, readOptionalImageFile, writeImageFile } from "../src/lib/media-files";
import { imageContentType, maxImageBytes } from "../src/lib/media";
import { runtimeConfig } from "../src/lib/runtime-config";

async function main() {
  loadEnvConfig(process.cwd());
  let downloaded = 0;
  for (const [local, original] of samplePhotoSources) {
    const relative = `samples/${local.split("/").at(-1)}`;
    const existing = await readOptionalImageFile(relative);
    if (existing) {
      if (imageContentType(existing) !== "image/jpeg") throw new Error("Existing sample photo is not a JPEG.");
      continue;
    }
    // Force JPEG rather than accepting content negotiation's WebP/AVIF.
    const url = new URL(original);
    url.searchParams.set("fm", "jpg");
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`Sample photo download failed: HTTP ${response.status}.`);
    if (!response.body) throw new Error("Sample photo download returned no body.");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maxImageBytes) throw new Error("Sample photo exceeds the 5 MB limit.");
        chunks.push(part.value);
      }
    } finally { await reader.cancel(); }
    const bytes = Buffer.concat(chunks);
    if (imageContentType(bytes) !== "image/jpeg") throw new Error("Downloaded sample photo is not a JPEG.");
    await writeImageFile(relative, bytes);
    downloaded++;
  }
  const config = runtimeConfig();
  const location = config.mode === "aks" ? `${config.blobEndpoint}/${config.blobContainer}` : mediaDirectory();
  console.log(`Sample photos ready in ${location}: ${samplePhotoSources.size} files (${downloaded} downloaded).`);
}
void main().catch(error => { console.error(error instanceof Error ? error.message : "Sample photo import failed."); process.exitCode = 1; });
