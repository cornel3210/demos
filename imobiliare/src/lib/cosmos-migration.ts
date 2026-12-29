import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { absoluteImagePath, imageFilePath, mediaFileSchema, writeImageFile } from "./media-files";
import { defaults, rowSchema, type RecordRow, type Table } from "./records";
import { storageTables } from "./storage-migration";
import type { CosmosRecords } from "./cosmos-records";

export async function migrateSQLiteToCosmos(sourcePath: string, target: CosmosRecords, sourceMediaDirectory = join(dirname(resolve(sourcePath)), "media")) {
  const source = new DatabaseSync(resolve(/* turbopackIgnore: true */ sourcePath), { readOnly: true });
  let snapshotOpen = false;
  try {
    source.exec("BEGIN");
    snapshotOpen = true;
    const names = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    if (!names.has("users") || !names.has("favorites")) throw new Error("Source is not a HomeAtlas SQLite database.");
    if (names.has("media") && names.has("media_files")) throw new Error("Source has both legacy and file-backed photo tables; resolve the incomplete upgrade before importing.");
    if (source.prepare("PRAGMA foreign_key_check").get()) throw new Error("Source has invalid foreign-key references.");
    await target.assertEmpty();
    const sourceTable = (table: Table) => table === "media_files" && names.has("media") ? "media" : table;
    const convert = async (table: Table, value: Record<string, unknown>): Promise<{ row: RecordRow; bytes?: Uint8Array }> => {
      if (table === "media_files") {
        const legacy = sourceTable(table) === "media";
        const filePath = legacy ? imageFilePath(String(value.owner_id), String(value.id), String(value.content_type)) : String(value.file_path);
        const bytes = legacy ? value.bytes : await readFile(absoluteImagePath(filePath, sourceMediaDirectory));
        if (!(bytes instanceof Uint8Array)) throw new Error("Source photo bytes are invalid.");
        const row = mediaFileSchema.parse({ ...value, file_path: filePath, byte_size: legacy ? bytes.byteLength : value.byte_size });
        if (bytes.byteLength !== row.byte_size) throw new Error("Source photo file does not match its metadata.");
        return { row, bytes };
      }
      const row = rowSchema.parse(value);
      if (table === "users") {
        if (row.role === "consumer") row.role = "user";
        if (row.role === "partner") row.role = "broker";
      }
      return { row: defaults(table, row) };
    };
    // Reject invalid rows and missing photos before publishing any destination data.
    for (const table of storageTables) if (names.has(sourceTable(table))) {
      for (const value of source.prepare(`SELECT * FROM "${sourceTable(table)}"`).iterate()) await convert(table, value);
    }
    await target.markMigration("loading");
    const counts: Record<string, number> = {};
    for (const table of storageTables) {
      counts[table] = 0;
      if (!names.has(sourceTable(table))) continue;
      for (const value of source.prepare(`SELECT * FROM "${sourceTable(table)}"`).iterate()) {
        const { row, bytes } = await convert(table, value);
        if (bytes) await writeImageFile(String(row.file_path), bytes);
        await target.insert(table, row);
        counts[table]++;
      }
    }
    for (const table of ["messages", "audit"] as const) {
      const value = names.has(table) ? source.prepare(`SELECT MAX(id) AS maximum FROM "${table}"`).get()?.maximum : 0;
      await target.setSequence(table, Number(value ?? 0));
    }
    for (const table of storageTables) {
      const destination = await target.all(table);
      if (destination.length !== counts[table]) throw new Error(`Cosmos import verification failed for ${table}.`);
      const normalize = (row: RecordRow) => JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)));
      const remaining = new Set(destination.map(normalize));
      if (names.has(sourceTable(table))) for (const value of source.prepare(`SELECT * FROM "${sourceTable(table)}"`).iterate()) {
        if (!remaining.delete(normalize((await convert(table, value)).row))) throw new Error(`Cosmos import verification failed for ${table}.`);
      }
      if (remaining.size) throw new Error(`Cosmos import verification failed for ${table}.`);
    }
    source.exec("COMMIT");
    snapshotOpen = false;
    await target.markMigration("complete");
    return counts;
  } catch (error) {
    if (snapshotOpen) source.exec("ROLLBACK");
    throw error;
  } finally { source.close(); }
}
