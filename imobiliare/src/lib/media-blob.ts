import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient, type ContainerClient } from "@azure/storage-blob";
import { createHash } from "node:crypto";
import { runtimeConfig } from "./runtime-config";

const globals = globalThis as typeof globalThis & { homeAtlasBlobContainer?: ContainerClient };
export function blobContainer(): ContainerClient {
  if (globals.homeAtlasBlobContainer) return globals.homeAtlasBlobContainer;
  const config = runtimeConfig();
  if (config.mode !== "aks") throw new Error("Azure Blob storage is not enabled.");
  const service = new BlobServiceClient(config.blobEndpoint, new DefaultAzureCredential(), {
    retryOptions: { maxTries: 3, tryTimeoutInMs: 10000 },
  });
  return globals.homeAtlasBlobContainer = service.getContainerClient(config.blobContainer);
}
function blobError(error: unknown, status: number, ...codes: string[]) {
  return error instanceof Error && "statusCode" in error && error.statusCode === status &&
    "code" in error && codes.includes(String(error.code));
}
export function missingBlob(error: unknown) {
  return blobError(error, 404, "BlobNotFound");
}
export async function readBlobImage(path: string, limit: number) {
  const result = await blobContainer().getBlobClient(path).download(0, undefined, { abortSignal: AbortSignal.timeout(15000) });
  const stream = result.readableStreamBody;
  if (!stream) throw new Error("Blob photo download returned no body.");
  const length = result.contentLength;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length <= 0 || length > limit) {
    stream.destroy();
    throw new Error("Stored Blob photo exceeds the supported image size.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > limit) {
      stream.destroy();
      throw new Error("Stored Blob photo exceeds the supported image size.");
    }
    chunks.push(bytes);
  }
  if (size !== length) throw new Error("Blob photo download was incomplete.");
  return Buffer.concat(chunks);
}
export async function writeBlobImage(path: string, bytes: Uint8Array, contentType: string, limit: number) {
  try {
    await blobContainer().getBlockBlobClient(path).upload(bytes, bytes.byteLength, {
      conditions: { ifNoneMatch: "*" }, abortSignal: AbortSignal.timeout(15000),
      blobHTTPHeaders: {
        blobContentType: contentType, blobContentMD5: createHash("md5").update(bytes).digest(),
      },
    });
  } catch (error) {
    // Immutable keys make concurrent uploads and retried imports safe across pods.
    if (!blobError(error, 412, "ConditionNotMet") && !blobError(error, 409, "BlobAlreadyExists")) throw error;
    if (!(await readBlobImage(path, limit)).equals(Buffer.from(bytes))) {
      throw new Error("Existing photo file differs from source bytes; import stopped.");
    }
  }
}
export async function removeBlobImages(paths: string[]) {
  for (const path of paths) {
    try {
      await blobContainer().getBlobClient(path).delete({
        deleteSnapshots: "include", abortSignal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      if (!missingBlob(error)) throw error;
    }
  }
}
export async function checkBlobStorage() {
  const properties = await blobContainer().getProperties({ abortSignal: AbortSignal.timeout(10000) });
  if (properties.blobPublicAccess) throw new Error("The photo Blob container must be private.");
}
