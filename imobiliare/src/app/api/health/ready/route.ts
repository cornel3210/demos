import { records } from "@/lib/persistence";
import { checkMediaStorage } from "@/lib/media-files";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET() {
  try {
    await (await records()).all("users", { limit: 1 });
    await checkMediaStorage();
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Readiness check failed", { type: error instanceof Error ? error.name : "UnknownError" });
    return Response.json({ ok: false }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
