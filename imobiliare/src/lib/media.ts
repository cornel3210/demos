import type { NextRequest } from "next/server";
import type { Database } from "./database";
import { records } from "./persistence";
import { SqlRecords, type Records } from "./records";
import { imageFilePath, maxImageBytes, mediaFileSchema, readImageFile, writeImageFile } from "./media-files";
import { boundedBody, HttpError } from "./http";

export { maxImageBytes } from "./media-files";
export async function storeImage(connection: Database | Records, userId: string, contentType: string, image: Uint8Array, id = crypto.randomUUID(), createdAt = new Date().toISOString()) {
  const filePath = imageFilePath(userId, id, contentType);
  await writeImageFile(filePath, image);
  const store = "kind" in connection ? connection : new SqlRecords(connection);
  await store.insert("media_files", { id, owner_id: userId, content_type: contentType, file_path: filePath, byte_size: image.byteLength, created_at: createdAt });
  return `/api/media/${id}`;
}
export async function readStoredImage(id: string) {
  const value = await (await records()).get("media_files", { id });
  if (!value) throw new HttpError(404, "Photo not found.");
  const row = mediaFileSchema.parse(value);
  if (!await (await records()).get("users", { id: row.owner_id })) throw new HttpError(404, "Photo not found.");
  return { bytes: await readImageFile(row.file_path, row.byte_size), contentType: row.content_type };
}
export async function copyOwnedImage(id: string, ownerId: string, targetId: string, copyId = crypto.randomUUID()) {
  const connection = await records();
  const value = await connection.get("media_files", { id, owner_id: ownerId });
  if (!value) throw new HttpError(400, "Choose photos uploaded by this account.");
  const row = mediaFileSchema.parse(value);
  return storeImage(connection, targetId, row.content_type, await readImageFile(row.file_path, row.byte_size), copyId);
}
export function imageContentType(bytes: Uint8Array): string | null {
  const b = Buffer.from(bytes);
  if (b.length < 24) return null;
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    b.toString("ascii", 12, 16) === "IHDR" && b.readUInt32BE(16) > 0 && b.readUInt32BE(20) > 0) return "image/png";
  if (b[0] === 255 && b[1] === 216 && b[2] === 255 && b[b.length - 2] === 255 && b[b.length - 1] === 217) return "image/jpeg";
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" &&
    ["VP8 ", "VP8L", "VP8X"].includes(b.toString("ascii", 12, 16))) return "image/webp";
  return null;
}

export async function uploadImage(req: NextRequest, userId: string) {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.startsWith("multipart/form-data;")) throw new HttpError(400, "Upload an image using the photo chooser.");
  const bytes = await boundedBody(req, maxImageBytes + 16384);
  let form: FormData;
  try {
    form = await new Request(req.url, { method: "POST", headers: { "content-type": contentType }, body: bytes }).formData();
  } catch { throw new HttpError(400, "Invalid image upload."); }
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0 || file.size > maxImageBytes) {
    throw new HttpError(400, "Choose a JPG, PNG or WebP image up to 5 MB.");
  }
  const image = new Uint8Array(await file.arrayBuffer());
  const type = imageContentType(image);
  if (!type || type !== file.type) throw new HttpError(400, "The file must be a JPG, PNG or WebP image, not a renamed document.");
  const id = crypto.randomUUID();
  return (await records()).operation(async connection => {
    if (!await connection.get("users", { id: userId })) throw new HttpError(404, "Account not found.");
    const size = (await connection.all("media_files", { where: { owner_id: userId } })).reduce((total, row) => total + Number(row.byte_size), 0);
    if (size + image.byteLength > 100 * 1024 * 1024) throw new HttpError(409, "This account has reached its 100 MB image-storage limit.");
    return { url: await storeImage(connection, userId, type, image, id) };
  });
}

export async function requireOwnedImages(urls: string[], userId: string, allowedSamplePhotos: readonly string[] = []) {
  const connection = await records();
  for (const url of urls.filter(Boolean)) {
    if (allowedSamplePhotos.includes(url)) continue;
    if (!await connection.get("media_files", { id: url.slice("/api/media/".length), owner_id: userId })) {
      throw new HttpError(400, "Choose photos uploaded by this account.");
    }
  }
}
