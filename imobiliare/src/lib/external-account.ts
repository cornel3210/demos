import { randomUUID } from "node:crypto";
import { records } from "./persistence";
import { HttpError } from "./http";

export async function provisionExternalAccount(identity: { iss: string; sub: string; email: string; name?: string }, label = "external") {
  const { iss, sub, email, name } = identity;
  const id = randomUUID();
  return (await records()).operation(async store => {
    const existing = await store.get("users", { external_issuer: iss, external_subject: sub });
    if (existing) {
      if (existing.email !== email || existing.email_verified !== 1) {
        throw new HttpError(409, `The email for this ${label} identity has changed. Contact the site operator.`);
      }
      return String(existing.id);
    }
    if (await store.get("users", { email })) {
      throw new HttpError(409, "This email is already used by another HomeAtlas account. Accounts are not linked.");
    }
    const inserted = await store.insert("users", {
      id, name: (name || email.split("@")[0]).slice(0, 80), email, password: "", role: "user",
      external_issuer: iss, external_subject: sub, email_verified: 1,
    }, true);
    if (!inserted) throw new HttpError(409, "This account was created concurrently. Please sign in again.");
    return id;
  });
}
