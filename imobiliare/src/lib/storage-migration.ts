import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { absoluteImagePath, imageFilePath, mediaFileSchema, writeImageFile } from "./media-files";
import type { Database } from "./database";

// Parent rows precede dependent rows; tombstones intentionally have no foreign key.
export const storageTables = [
  "users", "sessions", "auth_requests", "favorites", "saved_searches", "leads", "reports", "rate_limits", "audit",
  "media_files", "property_listings", "property_import_runs", "property_import_items", "assigned_sample_properties", "conversations", "messages",
] as const;
const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

export async function migrateSQLite(sourcePath: string, target: Database, sourceMediaDirectory = join(dirname(resolve(sourcePath)), "media")) {
  if (target.dialect !== "postgres") throw new Error("Migration requires a PostgreSQL target, not local SQLite.");
  const source = new DatabaseSync(resolve(/* turbopackIgnore: true */ sourcePath), { readOnly: true });
  try {
    source.exec("BEGIN");
    const tables = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    if (!tables.has("users") || !tables.has("favorites")) throw new Error("Source is not a HomeAtlas SQLite database.");
    if (tables.has("media") && tables.has("media_files")) throw new Error("Source has both legacy and file-backed photo tables; resolve the incomplete upgrade before importing.");
    const counts = await target.transaction(async connection => {
      // Exclude application writes until all rows and sequences have committed.
      await connection.prepare(`LOCK TABLE ${storageTables.map(identifier).join(", ")} IN ACCESS EXCLUSIVE MODE`).all();
      for (const table of storageTables) {
        const row = await connection.prepare(`SELECT COUNT(*) AS count FROM ${identifier(table)}`).get();
        if (Number(row?.count) !== 0) throw new Error(`Target is not empty (${table}). Migration will not overwrite existing data.`);
      }
      const imported: Record<string, number> = {};
      for (const table of storageTables) {
        imported[table] = 0;
        if (table === "media_files") {
          const sourceTable = tables.has("media_files") ? "media_files" : tables.has("media") ? "media" : undefined;
          if (sourceTable) for (const row of source.prepare(`SELECT * FROM ${sourceTable}`).iterate()) {
            const filePath = sourceTable === "media" ? imageFilePath(String(row.owner_id), String(row.id), String(row.content_type)) : String(row.file_path);
            const bytes = sourceTable === "media" ? row.bytes : await readFile(absoluteImagePath(filePath, sourceMediaDirectory));
            if (!(bytes instanceof Uint8Array)) throw new Error("Source photo bytes are invalid.");
            const metadata = mediaFileSchema.parse({
              ...row, file_path: filePath, byte_size: sourceTable === "media" ? bytes.byteLength : row.byte_size,
            });
            if (bytes.byteLength !== metadata.byte_size) throw new Error("Source photo file does not match its metadata.");
            await writeImageFile(filePath, bytes);
            await connection.prepare("INSERT INTO media_files (id,owner_id,content_type,file_path,byte_size,created_at) VALUES (?, ?, ?, ?, ?, ?)")
              .run(metadata.id, metadata.owner_id, metadata.content_type, filePath, metadata.byte_size, metadata.created_at);
            imported[table]++;
          }
          continue;
        }
        if (!tables.has(table)) continue;
        const columns = source.prepare(`PRAGMA table_info(${identifier(table)})`).all().map(row => String(row.name));
        const query = `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(",")}) VALUES (${columns.map(() => "?").join(",")})`;
        for (const row of source.prepare(`SELECT * FROM ${identifier(table)}`).iterate()) {
          await connection.prepare(query).run(...columns.map(column => row[column]));
          imported[table]++;
        }
      }
      for (const table of ["audit", "messages"]) {
        await connection.prepare(`SELECT setval(pg_get_serial_sequence('${table}', 'id'),
          COALESCE(MAX(id), 1), MAX(id) IS NOT NULL) FROM ${table}`).get();
      }
      await connection.prepare("UPDATE users SET role = 'user' WHERE role = 'consumer'").run();
      await connection.prepare("UPDATE users SET role = 'broker' WHERE role = 'partner'").run();
      return imported;
    });
    source.exec("COMMIT");
    return counts;
  } catch (error) {
    source.exec("ROLLBACK");
    throw error;
  } finally { source.close(); }
}
