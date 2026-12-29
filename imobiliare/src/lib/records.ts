import { createHash } from "node:crypto";
import { z } from "zod";
import { db } from "./db";
import type { Database } from "./database";
import { removeImageFiles } from "./media-files";

export const tables = {
  users: ["id", "name", "email", "password", "role", "phone", "location", "bio", "is_fictional", "profile_details", "external_issuer", "external_subject", "email_verified"],
  sessions: ["token", "user_id", "expires", "impersonated_user_id", "auth_provider"],
  auth_requests: ["id", "expires", "payload"],
  favorites: ["user_id", "listing_id"],
  saved_searches: ["id", "user_id", "name", "query", "created_at"],
  leads: ["id", "listing_id", "user_id", "name", "email", "phone", "message", "kind", "tour_date", "status", "created_at", "idempotency_key", "payload_hash"],
  reports: ["id", "listing_id", "reason", "details", "created_at"],
  rate_limits: ["key", "count", "resets"],
  audit: ["id", "actor", "action", "target", "created_at", "subject"],
  media_files: ["id", "owner_id", "content_type", "file_path", "byte_size", "created_at"],
  property_listings: ["id", "owner_id", "payload", "status", "created_at", "updated_at"],
  property_import_runs: ["id", "owner_id", "payload", "status", "created_at", "updated_at"],
  property_import_items: ["id", "owner_id", "run_id", "source_url", "payload", "status", "created_at", "updated_at"],
  assigned_sample_properties: ["listing_id"],
  conversations: ["id", "listing_id", "buyer_id", "owner_id", "buyer_read_id", "owner_read_id", "created_at", "updated_at"],
  messages: ["id", "conversation_id", "sender_id", "body", "created_at", "client_id"],
} as const;
export type Table = keyof typeof tables;
export type Value = string | number | null;
export type RecordRow = Record<string, Value>;
export type Where = Record<string, Value | { lt?: Value; lte?: Value; gt?: Value; contains?: string }>;
export type Query = { where?: Where; order?: [string, "asc" | "desc"][]; limit?: number; offset?: number };
export const rowSchema = z.record(z.string(), z.union([z.string(), z.number().finite(), z.null()]));
export interface Records {
  readonly kind: "sql" | "cosmos";
  all(table: Table, query?: Query): Promise<RecordRow[]>;
  sum?(table: Table, column: string, where?: Where): Promise<number>;
  get(table: Table, where: Where): Promise<RecordRow | undefined>;
  insert(table: Table, row: RecordRow, ignoreConflict?: boolean): Promise<RecordRow | undefined>;
  update(table: Table, where: Where, changes: RecordRow): Promise<number>;
  remove(table: Table, where: Where): Promise<number>;
  operation<T>(fn: (records: Records) => Promise<T>): Promise<T>;
  deleteUser(id: string): Promise<void>;
}
export function field(table: Table, name: string) {
  if (!(tables[table] as readonly string[]).includes(name)) throw new Error(`Unknown ${table} field: ${name}`);
  return name;
}
export function defaults(table: Table, row: RecordRow): RecordRow {
  const values: Partial<Record<Table, RecordRow>> = {
    users: { role: "user", phone: "", location: "", bio: "", is_fictional: 0, profile_details: "{}", external_issuer: null, external_subject: null, email_verified: 0 },
    sessions: { impersonated_user_id: null, auth_provider: "local" }, leads: { status: "new", tour_date: null }, audit: { subject: null },
    conversations: { buyer_read_id: 0, owner_read_id: 0 },
  };
  const result = { ...values[table], ...row };
  for (const key of Object.keys(result)) field(table, key);
  const parsed = rowSchema.parse(result);
  const numeric = new Set(["expires", "count", "resets", "byte_size", "is_fictional", "email_verified", "buyer_read_id", "owner_read_id"]);
  const nullable = new Set(table === "users" ? ["external_issuer", "external_subject"] : table === "leads" ? ["user_id", "tour_date"] : table === "sessions" ? ["impersonated_user_id"] : table === "audit" ? ["subject"] : []);
  for (const key of tables[table]) {
    const value = parsed[key];
    if (key === "id" && (table === "messages" || table === "audit")) {
      if (value !== undefined) z.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(value);
    } else if (!(value === null && nullable.has(key))) {
      if (numeric.has(key)) z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(value);
      else z.string().parse(value);
    }
  }
  if (table === "media_files") z.number().positive().parse(parsed.byte_size);
  if (table === "users") {
    z.enum(["user", "broker", "admin"]).parse(parsed.role);
    z.union([z.literal(0), z.literal(1)]).parse(parsed.is_fictional);
    z.union([z.literal(0), z.literal(1)]).parse(parsed.email_verified);
    if ((parsed.external_issuer === null) !== (parsed.external_subject === null) ||
      (parsed.external_issuer !== null && (parsed.email_verified !== 1 || !parsed.external_issuer || !parsed.external_subject))) {
      throw new Error("External accounts require a complete identity and verified email.");
    }
  }
  if (table === "property_listings") z.enum(["active", "withdrawn"]).parse(parsed.status);
  return parsed;
}
export function identity(table: Table, row: RecordRow): string {
  const parts = table === "favorites" ? [row.user_id, row.listing_id]
    : [row[table === "sessions" ? "token" : table === "rate_limits" ? "key" : table === "assigned_sample_properties" ? "listing_id" : "id"]];
  if (parts.some(value => value === undefined || value === null)) throw new Error(`Missing ${table} identity.`);
  return `${table}-${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;
}
export function uniqueKeys(table: Table, row: RecordRow): string[] {
  const values = table === "users" ? [["email", row.email], ...(row.external_issuer && row.external_subject ? [["external_identity", row.external_issuer, row.external_subject]] : [])]
    : table === "messages" ? [["client_id", row.client_id]]
    : table === "conversations" ? [["participants", row.listing_id, row.buyer_id]]
    : table === "leads" ? [["idempotency_key", row.idempotency_key]]
    : table === "media_files" ? [["file_path", row.file_path]] : [];
  return values.map(value => `unique-${table}-${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`);
}
function predicate(table: Table, where: Where = {}, dialect: Database["dialect"] = "sqlite") {
  const values: Value[] = [];
  const clauses = Object.entries(where).flatMap(([key, condition]) => {
    const column = `"${field(table, key)}"`;
    if (condition === null) return [`${column} IS NULL`];
    if (typeof condition !== "object") { values.push(condition); return [`${column} = ?`]; }
    return Object.entries(condition).map(([operator, value]) => {
      if (operator === "contains") {
        values.push(String(value).toLowerCase());
        return `${dialect === "sqlite" ? "instr" : "strpos"}(lower(${column}), ?) > 0`;
      }
      const op = { lt: "<", lte: "<=", gt: ">" }[operator];
      if (!op) throw new Error("Unsupported record predicate.");
      values.push(value);
      return `${column} ${op} ?`;
    });
  });
  return { sql: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "", values };
}
export class SqlRecords implements Records {
  readonly kind = "sql";
  constructor(private readonly injectedDatabase?: Database) {}
  get database() { return this.injectedDatabase ?? db(); }
  async sum(table: Table, column: string, where: Where = {}) {
    const filter = predicate(table, where, this.database.dialect);
    const row = await this.database.prepare(`SELECT COALESCE(SUM("${field(table, column)}"), 0) AS total FROM "${table}"${filter.sql}`).get(...filter.values);
    return z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(row?.total);
  }
  async all(table: Table, query: Query = {}) {
    const filter = predicate(table, query.where, this.database.dialect);
    const order = query.order?.length ? ` ORDER BY ${query.order.map(([key, direction]) => `"${field(table, key)}" ${direction === "desc" ? "DESC" : "ASC"}`).join(",")}` : "";
    const page = query.limit === undefined ? "" : " LIMIT ? OFFSET ?";
    const values = query.limit === undefined ? filter.values : [...filter.values, query.limit, query.offset ?? 0];
    return (await this.database.prepare(`SELECT * FROM "${table}"${filter.sql}${order}${page}`).all(...values)).map(value => rowSchema.parse(value));
  }
  async get(table: Table, where: Where) {
    if (this.database.dialect === "postgres" && this.database.inTransaction) {
      const filter = predicate(table, where, this.database.dialect);
      const row = await this.database.prepare(`SELECT * FROM "${table}"${filter.sql} LIMIT 1 FOR UPDATE`).get(...filter.values);
      return row ? rowSchema.parse(row) : undefined;
    }
    return (await this.all(table, { where, limit: 1 }))[0];
  }
  async insert(table: Table, row: RecordRow, ignoreConflict = false) {
    const keys = Object.keys(row).map(key => field(table, key));
    const result = await this.database.prepare(`INSERT INTO "${table}" (${keys.map(key => `"${key}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})${ignoreConflict ? " ON CONFLICT DO NOTHING" : ""} RETURNING *`).get(...keys.map(key => row[key]));
    return result ? rowSchema.parse(result) : undefined;
  }
  async update(table: Table, where: Where, changes: RecordRow) {
    const filter = predicate(table, where, this.database.dialect);
    const keys = Object.keys(changes).map(key => field(table, key));
    return (await this.database.prepare(`UPDATE "${table}" SET ${keys.map(key => `"${key}" = ?`).join(",")}${filter.sql}`)
      .run(...keys.map(key => changes[key]), ...filter.values)).changes;
  }
  async remove(table: Table, where: Where) {
    const filter = predicate(table, where, this.database.dialect);
    return (await this.database.prepare(`DELETE FROM "${table}"${filter.sql}`).run(...filter.values)).changes;
  }
  operation<T>(fn: (records: Records) => Promise<T>): Promise<T> { return this.database.transaction(() => fn(this)); }
  async deleteUser(id: string) {
    const paths = await this.operation(async store => {
      await store.get("users", { id });
      const photos = await store.all("media_files", { where: { owner_id: id } });
      await store.remove("leads", { user_id: id });
      await store.remove("users", { id });
      return photos.map(photo => String(photo.file_path));
    });
    await removeImageFiles(paths);
  }
}
