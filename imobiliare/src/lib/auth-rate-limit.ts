import { records } from "./persistence";
import { HttpError } from "./http";

export async function rateLimit(key: string, limit: number, windowMs = 900000) {
  const connection = await records();
  const now = Date.now();
  if (connection.kind === "sql") await connection.remove("rate_limits", { resets: { lte: now } });
  const count = await connection.operation(async store => {
    const row = await store.get("rate_limits", { key });
    const active = row && Number(row.resets) > now;
    const count = active ? Number(row.count) + 1 : 1;
    if (row) await store.update("rate_limits", { key }, { count, resets: active ? row.resets : now + windowMs });
    else await store.insert("rate_limits", { key, count, resets: now + windowMs });
    return count;
  });
  if (count > limit) throw new HttpError(429, "Too many attempts. Please try again later.");
}
