import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { HttpError } from "./http";
import { imageContentType, storeImage } from "./media";
import { maxImageBytes } from "./media-files";
import { records } from "./persistence";
import { fetchImportResource, importPhotoUrl } from "./property-import-source";
import { importedPhotoTransform } from "./property-import-types";

const execute = promisify(execFile);
export async function transformImportedPhotos(images: Uint8Array[]) {
  if (!images.length || images.length > 12) throw new HttpError(400, "Import between 1 and 12 photos at a time.");
  for (const bytes of images) if (!bytes.byteLength || bytes.byteLength > maxImageBytes || !imageContentType(bytes))
    throw new HttpError(400, "Imported photos must be JPG, PNG or WebP images up to 5 MB.");
  const script = resolve(/* turbopackIgnore: true */ process.env.HOMEATLAS_IMAGE_TRANSFORM_SCRIPT || join(process.cwd(), "..", "imagetranform", "transform.py"));
  const python = process.env.HOMEATLAS_IMAGE_TRANSFORM_PYTHON || "python";
  const directory = await mkdtemp(join(tmpdir(), "homeatlas-photo-import-"));
  try {
    const inputs: string[] = [];
    for (const [index, bytes] of images.entries()) {
      const input = join(directory, `photo-${index}.image`);
      await writeFile(input, bytes, { flag: "wx" });
      inputs.push(input);
    }
    const output = join(directory, "output");
    // Inspect dimensions before the external tool allocates its floating-point pixel buffers.
    const guard = "import sys; from PIL import Image\nfor name in sys.argv[1:]:\n with Image.open(name) as image:\n  if image.width < 2 or image.height < 2 or image.width * image.height > 40000000: raise ValueError('Photos must be at least 2 by 2 pixels and at most 40 megapixels')\n";
    try {
      await execute(python, ["-c", guard, ...inputs], { timeout: 30000, maxBuffer: 65536, windowsHide: true });
      await execute(python, [script, ...inputs, "--yaw", String(importedPhotoTransform.yaw), "--pitch", String(importedPhotoTransform.pitch), "--output-dir", output],
        { timeout: 120000, maxBuffer: 65536, windowsHide: true });
    } catch (error) {
      console.error("Imported photo transformation failed:", error);
      throw new HttpError(422, "Photo transformation failed. Check the configured Python executable, transform.py and its dependencies; use 2x2 to 40-megapixel images. No original photos were imported.");
    }
    const transformed: Buffer[] = [];
    for (const index of images.keys()) {
      const filename = join(output, `photo-${index}_view.png`);
      const size = (await stat(filename)).size;
      if (!size || size > maxImageBytes) throw new HttpError(422, "A transformed PNG exceeds 5 MB. Resize the source photo and try again.");
      const bytes = await readFile(filename);
      if (imageContentType(bytes) !== "image/png") throw new HttpError(422, "The transformation tool did not produce a valid PNG.");
      transformed.push(bytes);
    }
    return transformed;
  } finally { await rm(directory, { recursive: true, force: true }); }
}
export async function storeImportedPhotos(userId: string, images: Uint8Array[]) {
  const transformed = await transformImportedPhotos(images);
  return (await records()).operation(async store => {
    if (!await store.get("users", { id: userId })) throw new HttpError(404, "Account not found.");
    const size = store.sum ? await store.sum("media_files", "byte_size", { owner_id: userId })
      : (await store.all("media_files", { where: { owner_id: userId } })).reduce((sum, row) => sum + Number(row.byte_size), 0);
    if (size + transformed.reduce((sum, bytes) => sum + bytes.byteLength, 0) > 100 * 1024 * 1024 * 1024)
      throw new HttpError(409, "This account has reached its 100 GB imported-image storage limit.");
    const photos: string[] = [];
    for (const bytes of transformed) photos.push(await storeImage(store, userId, "image/png", bytes));
    return photos;
  });
}
export async function importRemotePhotos(userId: string, urls: string[], fetcher: typeof fetch = fetch, photoUrl = importPhotoUrl) {
  if (!urls.length) return [];
  if (urls.length > 12) throw new HttpError(400, "You can import up to 12 property photos.");
  const images: Buffer[] = new Array(urls.length);
  let next = 0;
  const downloads = await Promise.allSettled(Array.from({ length: Math.min(3, urls.length) }, async () => {
    while (next < urls.length) {
      const index = next++;
      images[index] = await fetchImportResource(urls[index], "photo", fetcher, photoUrl);
    }
  }));
  const failure = downloads.find(result => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
  return storeImportedPhotos(userId, images);
}
