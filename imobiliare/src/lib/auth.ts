import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { recordAudit, userFromRecord } from "./db";
import { records } from "./persistence";
import type { User } from "./types";
import { authConfig } from "./auth-config";
import { enabledSocialProvider } from "./social-config";

export const SESSION_COOKIE = "homeatlas_session";
export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export function verifyPassword(password: string, encoded: string) {
  const [salt, hash] = encoded.split(":");
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  const actual = scryptSync(password, salt, 64);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
export type Session = { token: string; actor: User; user: User };

export async function currentSession(): Promise<Session | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const hash = tokenHash(token);
  const connection = await records();
  const row = await connection.get("sessions", { token: hash, expires: { gt: Date.now() } });
  if (!row) return null;
  const provider = String(row.auth_provider ?? "local");
  const social = enabledSocialProvider(provider);
  if (!social && provider !== authConfig().sessionProvider) return null;
  const actorRow = await connection.get("users", { id: row.user_id });
  const userRow = row.impersonated_user_id ? await connection.get("users", { id: row.impersonated_user_id }) : actorRow;
  if (actorRow?.role === "admin" && !userRow && row.impersonated_user_id) {
    await connection.update("sessions", { token: hash, impersonated_user_id: row.impersonated_user_id }, { impersonated_user_id: null });
    return currentSession();
  }
  if (!actorRow || !userRow) {
    await connection.remove("sessions", { token: hash });
    return null;
  }
  const config = authConfig();
  if (social ? actorRow.external_issuer !== social.issuer || actorRow.email_verified !== 1 :
    config.provider === "local" ? !!actorRow.external_issuer :
      actorRow.external_issuer !== config.issuer || actorRow.email_verified !== 1) return null;
  const actor = userFromRecord(actorRow), user = userFromRecord(userRow);
  if (row.impersonated_user_id && (actor.role !== "admin" || user.role === "admin")) {
    await connection.remove("sessions", { token: hash });
    console.warn("Revoked invalid impersonation session", { actor: actor.id, subject: user.id });
    return null;
  }
  return { token: hash, actor, user };
}
export async function currentUser() {
  return (await currentSession())?.user ?? null;
}
export async function impersonate(session: Session, targetId: string | null) {
  (await (await records()).operation(async connection => {
    await connection.update("sessions", { token: session.token }, { impersonated_user_id: targetId });
    (await recordAudit(session.actor.id, targetId ?? session.user.id,
      targetId ? "impersonation:start" : "impersonation:stop", targetId ?? session.user.id));
  }));
}
export async function createSession(userId: string, provider = authConfig().sessionProvider) {
  if (provider !== authConfig().sessionProvider && !enabledSocialProvider(provider)) {
    throw new Error("The selected authentication provider is disabled.");
  }
  const token = randomBytes(32).toString("hex");
  const expires = Date.now() + 7 * 86400000;
  const connection = await records();
  if (connection.kind === "sql") await connection.remove("sessions", { expires: { lte: Date.now() } });
  await deleteSession();
  await connection.insert("sessions", { token: tokenHash(token), user_id: userId, expires, auth_provider: provider });
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production",
    expires: new Date(expires), path: "/",
  });
}
export async function deleteSession() {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    const session = await currentSession();
    (await (await records()).operation(async connection => {
      if (session && session.actor.id !== session.user.id) {
        (await recordAudit(session.actor.id, session.user.id, "impersonation:logout", session.user.id));
      }
      await connection.remove("sessions", { token: tokenHash(token) });
    }));
  }
  jar.delete(SESSION_COOKIE);
}
