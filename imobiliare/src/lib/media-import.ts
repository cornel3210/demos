import { lstat, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkMediaStorage, maxImageBytes, readImageFile, writeImageFile } from "./media-files";
import { imageContentType } from "./media";
import { runtimeConfig } from "./runtime-config";

export async function importLocalPhotos(sourceRoot: string) {
  if (runtimeConfig().mode !== "aks") throw new Error("Configure AKS/Blob mode before importing photos.");
  const root = resolve(/* turbopackIgnore: true */ sourceRoot);
  await checkMediaStorage();
  let count = 0;
  const walk = async (directory: string, prefix = "") => {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Photo import requires ordinary directories, not symlinks.");
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const source = join(directory, entry.name), key = `${prefix}${entry.name}`;
      if (entry.isDirectory()) await walk(source, `${key}/`);
      else {
        if (!entry.isFile()) throw new Error("Photo import does not follow symlinks or special files.");
        const metadata = await lstat(source);
        if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0 || metadata.size > maxImageBytes) {
          throw new Error("Source photo is not an ordinary image file up to 5 MB.");
        }
        const bytes = await readFile(source);
        const type = imageContentType(bytes);
        if (!type || !key.endsWith(type === "image/jpeg" ? ".jpg" : type === "image/png" ? ".png" : ".webp")) {
          throw new Error("Source photo extension does not match its image bytes.");
        }
        await writeImageFile(key, bytes);
        if (!(await readImageFile(key, bytes.byteLength)).equals(bytes)) throw new Error("Imported Blob bytes do not match the source.");
        count++;
      }
    }
  };
  await walk(root);
  return count;
}
