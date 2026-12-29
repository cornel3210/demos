import { access, mkdir, open, readFile, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { z } from "zod";
import { runtimeConfig } from "./runtime-config";

const extensions: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
export const maxImageBytes = 5 * 1024 * 1024;

function validateImagePath(path: string) {
  if (!/^[a-zA-Z0-9._/-]+$/.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Photo path is outside the configured storage directory.");
  }
}
export function mediaDirectory() {
  return resolve(/* turbopackIgnore: true */ process.env.HOMEATLAS_MEDIA_DIR || "data/media");
}
export function imageFilePath(ownerId: string, id: string, contentType: string) {
  z.uuid().parse(ownerId);
  z.uuid().parse(id);
  const extension = extensions[contentType];
  if (!extension) throw new Error("Unsupported stored photo content type.");
  return `${ownerId}/${id.slice(0, 2)}/${id}.${extension}`;
}
export function absoluteImagePath(relativePath: string, directory = mediaDirectory()) {
  validateImagePath(relativePath);
  const root = resolve(directory);
  const filename = resolve(root, ...relativePath.split("/"));
  if (!filename.startsWith(root + sep)) throw new Error("Photo path is outside the configured storage directory.");
  return filename;
}
export async function writeImageFile(relativePath: string, bytes: Uint8Array) {
  validateImagePath(relativePath);
  const contentType = Object.keys(extensions).find(type => relativePath.endsWith(`.${extensions[type]}`));
  if (!contentType || !bytes.byteLength || bytes.byteLength > maxImageBytes) throw new Error("Unsupported photo type or size.");
  if (runtimeConfig().mode === "aks") return (await import("./media-blob")).writeBlobImage(relativePath, bytes, contentType, maxImageBytes);
  const filename = absoluteImagePath(relativePath);
  await mkdir(dirname(filename), { recursive: true });
  let file;
  try {
    file = await open(filename, "wx");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    // A retried migration may find its previously exported file.
    if (!(await readFile(filename)).equals(Buffer.from(bytes))) throw new Error("Existing photo file differs from database bytes; migration stopped.");
    return;
  }
  try {
    await file.writeFile(bytes);
    await file.sync();
  } catch (error) {
    await file.close();
    await unlink(filename);
    throw error;
  }
  await file.close();
}
export async function readImageFile(relativePath: string, byteSize?: number) {
  validateImagePath(relativePath);
  const bytes = runtimeConfig().mode === "aks" ? await (await import("./media-blob")).readBlobImage(relativePath, maxImageBytes)
    : await readFile(absoluteImagePath(relativePath));
  if (byteSize !== undefined && bytes.byteLength !== byteSize) throw new Error("Stored photo file size does not match its metadata.");
  return bytes;
}
export async function readOptionalImageFile(relativePath: string) {
  try { return await readImageFile(relativePath); }
  catch (error) {
    if (runtimeConfig().mode === "aks" ? (await import("./media-blob")).missingBlob(error) :
      error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}
export async function removeImageFiles(paths: string[]) {
  paths.forEach(validateImagePath);
  if (runtimeConfig().mode === "aks") return (await import("./media-blob")).removeBlobImages(paths);
  for (const path of paths) {
    try { await unlink(absoluteImagePath(path)); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
}
export async function checkMediaStorage() {
  if (runtimeConfig().mode === "aks") await (await import("./media-blob")).checkBlobStorage();
  else await access(mediaDirectory(), constants.R_OK | constants.W_OK);
}

export const mediaFileSchema = z.object({
  id: z.uuid(), owner_id: z.uuid(), content_type: z.enum(["image/jpeg", "image/png", "image/webp"]),
  file_path: z.string(), byte_size: z.number().int().positive(), created_at: z.string(),
}).superRefine((row, context) => {
  if (row.file_path !== imageFilePath(row.owner_id, row.id, row.content_type)) {
    context.addIssue({ code: "custom", message: "Stored photo path does not match its identity." });
  }
});
