import { parseArgs } from "node:util";
import { z } from "zod";
import { records } from "../src/lib/persistence";
import { db } from "../src/lib/db";
import { CosmosRecords } from "../src/lib/cosmos-records";
import type { Records } from "../src/lib/records";

let store: Records | undefined;
async function main() {
try {
  const { values } = parseArgs({ options: { user: { type: "string" }, role: { type: "string" } } });
  const id = z.uuid().parse(values.user), role = z.enum(["admin", "broker", "user"]).parse(values.role);
  store = await records();
  await store.operation(async connection => {
    const user = await connection.get("users", { id });
    if (!user?.external_issuer || !user.external_subject || user.email_verified !== 1) {
      throw new Error("Select an existing verified external user's HomeAtlas UUID. This command does not link or promote local accounts.");
    }
    await connection.update("users", { id }, { role });
    await connection.insert("audit", { actor: "operator", subject: id, action: "operator:set-role", target: role, created_at: new Date().toISOString() });
  });
  console.log(`Updated verified external account ${id} to role ${role}.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  if (store instanceof CosmosRecords) store.close();
  else if (store) await db().close();
}
}
void main();
