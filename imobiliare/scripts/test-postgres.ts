import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { spawn } from "node:child_process";
import { resolve } from "node:path";

async function main() {
  const database = await PGlite.create();
  const server = new PGLiteSocketServer({ db: database, host: "127.0.0.1", port: 0, maxConnections: 20 });
  try {
    await server.start();
    console.log("Browser validation using local PostgreSQL over the pg driver; no cloud resources.");
    process.exitCode = await new Promise<number>((accept, reject) => {
      const child = spawn(process.execPath, [resolve("node_modules", "@playwright", "test", "cli.js"), "test", ...process.argv.slice(2)], {
        stdio: "inherit",
        env: {
          ...process.env, HOMEATLAS_TEST_PROVIDER: "gcp", HOMEATLAS_TEST_POOL_SIZE: "1",
          HOMEATLAS_TEST_DATABASE_URL: `postgresql://postgres:postgres@${server.getServerConn()}/postgres`,
        },
      });
      child.once("error", reject);
      child.once("exit", code => accept(code ?? 1));
    });
  } finally { await server.stop(); await database.close(); }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
