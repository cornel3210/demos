import { AsyncLocalStorage } from "node:async_hooks";
import { CosmosClient, type DeleteOperation, type OperationInput, type SqlQuerySpec } from "@azure/cosmos";
import { z } from "zod";
import { defaults, field, identity, rowSchema, tables, uniqueKeys, type Query, type RecordRow, type Records, type Table, type Where } from "./records";
import { HttpError } from "./http";
import type { StorageConfig } from "./storage-config";
import { removeImageFiles } from "./media-files";

const partition = "homeatlas";
export type CosmosContainer = {
  item(id: string, partitionKey: string): { read(): Promise<{ resource?: unknown }> };
  items: {
    query(query: SqlQuerySpec, options: { partitionKey: string }): { fetchAll(): Promise<{ resources: unknown[] }> };
    batch(operations: OperationInput[], partitionKey: string): Promise<{ code?: number; result?: { statusCode: number }[] }>;
  };
};
type Document = { id: string; partition: string; table: string; data: RecordRow; _etag?: string };
type Scope = { original: Map<string, Document | undefined>; pending: Map<string, Document | null>; guards: Set<string> };
const documentSchema = z.object({
  id: z.string(), partition: z.literal(partition), table: z.string(), data: rowSchema, _etag: z.string(),
});
function matches(row: RecordRow, where: Where = {}) {
  return Object.entries(where).every(([key, condition]) => {
    const value = row[key];
    if (condition === null || typeof condition !== "object") return value === condition;
    return Object.entries(condition).every(([op, operand]) => {
      if (op === "contains") return String(value).toLowerCase().includes(String(operand).toLowerCase());
      if (value === null || value === undefined || operand === null) return false;
      if (op === "lt") return value < operand;
      if (op === "lte") return value <= operand;
      if (op === "gt") return value > operand;
      throw new Error("Unsupported record predicate.");
    });
  });
}
function status(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  return Number("code" in error ? error.code : "statusCode" in error ? error.statusCode : undefined);
}
function body(document: Document) {
  const expires = document.table === "sessions" || document.table === "auth_requests" ? document.data.expires : document.table === "rate_limits" ? document.data.resets : undefined;
  return { id: document.id, partition, table: document.table, data: document.data,
    ...(typeof expires === "number" ? { ttl: Math.max(1, Math.ceil((expires - Date.now()) / 1000)) } : {}) };
}

export class CosmosRecords implements Records {
  readonly kind = "cosmos";
  private readonly scope = new AsyncLocalStorage<Scope>();
  constructor(readonly container: CosmosContainer, private readonly client?: CosmosClient) {}
  close() { this.client?.dispose(); }

  private async read(id: string): Promise<Document | undefined> {
    const scope = this.scope.getStore();
    scope?.guards.add(id);
    if (scope?.pending.has(id)) return scope.pending.get(id) ?? undefined;
    if (scope?.original.has(id)) return scope.original.get(id);
    let document: Document | undefined;
    try {
      const response = await this.container.item(id, partition).read();
      document = response.resource === undefined ? undefined : documentSchema.parse(response.resource);
    } catch (error) {
      if (status(error) !== 404) throw error;
    }
    scope?.original.set(id, document);
    return document;
  }

  async all(table: Table, query: Query = {}): Promise<RecordRow[]> {
    const parameters: { name: string; value: string | number | null }[] = [{ name: "@table", value: table }];
    const clauses = ["c.table = @table"];
    for (const [key, condition] of Object.entries(query.where ?? {})) {
      const column = `c.data["${field(table, key)}"]`;
      const add = (operator: string, value: string | number | null) => {
        const name = `@p${parameters.length}`;
        parameters.push({ name, value });
        clauses.push(operator === "contains" ? `CONTAINS(LOWER(${column}), ${name})` : `${column} ${operator} ${name}`);
      };
      if (condition === null || typeof condition !== "object") add("=", condition);
      else for (const [operator, value] of Object.entries(condition)) {
        const op = { lt: "<", lte: "<=", gt: ">", contains: "contains" }[operator];
        if (!op) throw new Error("Unsupported record predicate.");
        add(op, operator === "contains" ? String(value).toLowerCase() : value);
      }
    }
    for (const [key] of query.order ?? []) field(table, key);
    if (query.limit !== undefined) z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(query.limit);
    if (query.offset !== undefined) z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(query.offset);
    const scope = this.scope.getStore();
    const ordered = query.order?.length === 1 ? ` ORDER BY c.data["${query.order[0][0]}"] ${query.order[0][1] === "desc" ? "DESC" : "ASC"}` : "";
    // Multi-field ordering and pending writes need the full matching set before pagination.
    const bounded = !scope?.pending.size && (query.order?.length ?? 0) <= 1 && query.limit !== undefined;
    const top = bounded ? `TOP ${(query.offset ?? 0) + (query.limit ?? 0)} ` : "";
    if (bounded && query.limit === 0) return [];
    const response = await this.container.items.query({
      query: `SELECT ${top}* FROM c WHERE ${clauses.join(" AND ")}${ordered}`, parameters,
    }, { partitionKey: partition }).fetchAll();
    const documents = new Map<string, Document>();
    for (const value of response.resources) {
      const document = documentSchema.parse(value);
      documents.set(document.id, document);
      if (!scope?.original.has(document.id)) scope?.original.set(document.id, document);
    }
    for (const [id, document] of scope?.pending ?? []) {
      documents.delete(id);
      if (document?.table === table && matches(document.data, query.where)) documents.set(id, document);
    }
    const rows = [...documents.values()].map(document => document.data).filter(row => matches(row, query.where));
    if (query.order?.length) rows.sort((a, b) => {
      for (const [key, direction] of query.order ?? []) {
        field(table, key);
        const left = a[key], right = b[key];
        if (left === right) continue;
        const comparison = left === null ? -1 : right === null ? 1 : left < right ? -1 : 1;
        return direction === "desc" ? -comparison : comparison;
      }
      return 0;
    });
    return rows.slice(query.offset ?? 0, query.limit === undefined ? undefined : (query.offset ?? 0) + query.limit);
  }
  async get(table: Table, where: Where) {
    for (const key of Object.keys(where)) field(table, key);
    const keyFields = table === "favorites" ? ["user_id", "listing_id"] : [table === "sessions" ? "token" : table === "rate_limits" ? "key" : table === "assigned_sample_properties" ? "listing_id" : "id"];
    if (keyFields.every(key => key in where && (where[key] === null || typeof where[key] !== "object"))) {
      const keyRow = rowSchema.parse(Object.fromEntries(keyFields.map(key => [key, where[key]])));
      const document = await this.read(identity(table, keyRow));
      return document?.table === table && matches(document.data, where) ? document.data : undefined;
    }
    const row = (await this.all(table, { where, limit: 1 }))[0];
    if (row) this.scope.getStore()?.guards.add(identity(table, row));
    return row;
  }
  private stage(document: Document | null, id: string) {
    const scope = this.scope.getStore();
    if (!scope) throw new Error("Cosmos writes must run inside an operation.");
    scope.pending.set(id, document);
  }
  private async nextId(table: "messages" | "audit") {
    const id = `sequence-${table}`;
    const current = await this.read(id);
    const next = Number(current?.data.value ?? 0) + 1;
    if (!Number.isSafeInteger(next)) throw new Error("Sequence exceeds the supported integer range.");
    this.stage({ id, partition, table: "sequence", data: { value: next } }, id);
    return next;
  }
  async insert(table: Table, input: RecordRow, ignoreConflict = false): Promise<RecordRow | undefined> {
    if (!this.scope.getStore()) return this.operation(records => records.insert(table, input, ignoreConflict));
    const row = defaults(table, input);
    if (row.id === undefined && (table === "messages" || table === "audit")) row.id = await this.nextId(table);
    for (const key of tables[table]) if (row[key] === undefined) throw new Error(`Missing ${table} field: ${key}`);
    const id = identity(table, row);
    if (await this.read(id)) {
      if (ignoreConflict) return undefined;
      throw new HttpError(409, "A record with this identity already exists.");
    }
    const keys = uniqueKeys(table, row);
    for (const key of keys) if (await this.read(key)) {
      if (ignoreConflict) return undefined;
      throw new HttpError(409, "A record with these unique details already exists.");
    }
    await this.requireParents(table, row);
    this.stage({ id, partition, table, data: row }, id);
    for (const key of keys) this.stage({ id: key, partition, table: "unique", data: { recordId: id } }, key);
    return row;
  }
  private async requireParents(table: Table, row: RecordRow) {
    const userFields = table === "sessions" ? ["user_id", "impersonated_user_id"] : table === "favorites" || table === "saved_searches" || table === "leads" ? ["user_id"]
      : table === "media_files" || table === "property_listings" ? ["owner_id"]
      : table === "conversations" ? ["buyer_id", "owner_id"] : table === "messages" ? ["sender_id"] : [];
    for (const key of userFields) if (row[key] !== null && row[key] !== undefined && !await this.get("users", { id: row[key] })) {
      throw new HttpError(404, "Account not found.");
    }
    if (table === "conversations") {
      if (row.buyer_id === row.owner_id) throw new HttpError(400, "You cannot message yourself.");
      if (!await this.get("property_listings", { id: row.listing_id })) throw new HttpError(404, "Property not found.");
    }
    if (table === "messages") {
      const conversation = await this.get("conversations", { id: row.conversation_id });
      if (!conversation) throw new HttpError(404, "Conversation not found.");
      await this.requireParents("conversations", conversation);
    }
  }
  async update(table: Table, where: Where, changes: RecordRow): Promise<number> {
    if (!this.scope.getStore()) return this.operation(records => records.update(table, where, changes));
    for (const key of Object.keys(changes)) field(table, key);
    const rows = await this.all(table, { where });
    for (const row of rows) {
      const next = defaults(table, { ...row, ...changes });
      const id = identity(table, row);
      if (identity(table, next) !== id || JSON.stringify(uniqueKeys(table, next)) !== JSON.stringify(uniqueKeys(table, row))) {
        throw new Error("Updating record identities or unique fields is not supported.");
      }
      await this.requireParents(table, next);
      this.stage({ id, partition, table, data: next }, id);
    }
    return rows.length;
  }
  async remove(table: Table, where: Where): Promise<number> {
    if (!this.scope.getStore()) return this.operation(records => records.remove(table, where));
    const rows = await this.all(table, { where });
    for (const row of rows) {
      const id = identity(table, row);
      this.stage(null, id);
      for (const key of uniqueKeys(table, row)) { await this.read(key); this.stage(null, key); }
      if (table === "users") {
        for (const child of ["favorites", "saved_searches", "sessions"] as const) await this.remove(child, { user_id: row.id });
        await this.update("sessions", { impersonated_user_id: row.id }, { impersonated_user_id: null });
        await this.update("leads", { user_id: row.id }, { user_id: null });
        await this.remove("media_files", { owner_id: row.id });
        await this.remove("property_listings", { owner_id: row.id });
        await this.remove("conversations", { buyer_id: row.id });
        await this.remove("conversations", { owner_id: row.id });
        await this.remove("messages", { sender_id: row.id });
      }
      if (table === "property_listings") await this.remove("conversations", { listing_id: row.id });
      if (table === "conversations") await this.remove("messages", { conversation_id: row.id });
    }
    return rows.length;
  }
  async operation<T>(fn: (records: Records) => Promise<T>): Promise<T> {
    if (this.scope.getStore()) throw new Error("Nested persistence operations are not supported.");
    for (let attempt = 0; attempt < 6; attempt++) {
      const scope: Scope = { original: new Map(), pending: new Map(), guards: new Set() };
      try {
        return await this.scope.run(scope, async () => {
          const result = await fn(this);
          if (!scope.pending.size) return result;
          const operations: OperationInput[] = [];
          for (const [id, document] of scope.pending) {
            const previous = scope.original.get(id);
            if (document) operations.push(previous
              ? { operationType: "Replace", id, resourceBody: body(document), ifMatch: previous._etag }
              : { operationType: "Create", resourceBody: body(document) });
            else if (previous) {
              const deletion: DeleteOperation = { operationType: "Delete", id, ifMatch: previous._etag };
              operations.push(deletion);
            }
          }
          // Conditional replacements protect parent existence and quota/read-position checks from concurrent writes.
          for (const [id, document] of scope.original) if (document && scope.guards.has(id) && !scope.pending.has(id)) {
            operations.push({ operationType: "Replace", id, resourceBody: body(document), ifMatch: document._etag });
          }
          if (operations.length > 100 || Buffer.byteLength(JSON.stringify(operations)) > 1800000) {
            throw new HttpError(409, "This operation exceeds the Cosmos batch limit. No database changes were saved.");
          }
          const response = await this.container.items.batch(operations, partition);
          const failedIndex = response.result?.findIndex(item => item.statusCode >= 400 && item.statusCode !== 424) ?? -1;
          const failed = response.result?.[failedIndex];
          const operation = operations[failedIndex];
          const conflict = failed?.statusCode === 404 && operation && "ifMatch" in operation;
          if (failed || (response.code ?? 200) >= 400) throw Object.assign(new Error("Cosmos batch failed."), { code: conflict ? 412 : failed?.statusCode ?? response.code });
          if (!response.result || response.result.length !== operations.length || response.result.some(item => item.statusCode < 200 || item.statusCode >= 300)) {
            throw new Error("Cosmos returned an incomplete batch response.");
          }
          return result;
        });
      } catch (error) {
        if (![409, 412].includes(status(error) ?? 0) || error instanceof HttpError) throw error;
        if (attempt === 5) throw new HttpError(409, "Data changed concurrently. Please retry.");
      }
    }
    throw new Error("Cosmos retry limit exhausted.");
  }
  async setSequence(table: "messages" | "audit", value: number) {
    z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(value);
    await this.operation(async () => {
      const id = `sequence-${table}`;
      const current = await this.read(id);
      this.stage({ id, partition, table: "sequence", data: { value: Math.max(Number(current?.data.value ?? 0), value) } }, id);
    });
  }
  async migrationState() { return (await this.read("migration"))?.data.status; }
  async assertEmpty() {
    const response = await this.container.items.query({
      query: "SELECT TOP 1 c.id FROM c",
    }, { partitionKey: partition }).fetchAll();
    if (response.resources.length) throw new Error("Target is not empty. Cosmos import will not overwrite existing data.");
  }
  async markMigration(status: "loading" | "complete") {
    await this.operation(async () => {
      await this.read("migration");
      this.stage({ id: "migration", partition, table: "metadata", data: { status } }, "migration");
    });
  }
  private async erase(table: Table, where: Where, photos = false) {
    for (;;) {
      const count = await this.operation(async () => {
      const rows = await this.all(table, { where, limit: 25 });
      if (photos) await removeImageFiles(rows.map(row => String(row.file_path)));
      for (const row of rows) {
        this.stage(null, identity(table, row));
        for (const key of uniqueKeys(table, row)) { await this.read(key); this.stage(null, key); }
      }
      return rows.length;
      });
      if (!count) return;
    }
  }
  private async eraseConversations(where: Where) {
    for (;;) {
      const conversation = (await this.all("conversations", { where, limit: 1 }))[0];
      if (!conversation) return;
      await this.erase("messages", { conversation_id: conversation.id });
      await this.erase("conversations", { id: conversation.id });
    }
  }
  private async finishDeletion(user: RecordRow) {
    const id = String(user.id);
    await this.eraseConversations({ buyer_id: id });
    await this.eraseConversations({ owner_id: id });
    for (;;) {
      const listing = (await this.all("property_listings", { where: { owner_id: id }, limit: 1 }))[0];
      if (!listing) break;
      await this.eraseConversations({ listing_id: listing.id });
      await this.erase("property_listings", { id: listing.id });
    }
    await this.erase("messages", { sender_id: id });
    await this.erase("property_import_items", { owner_id: id });
    await this.erase("property_import_runs", { owner_id: id });
    for (const table of ["favorites", "saved_searches", "sessions", "leads"] as const) await this.erase(table, { user_id: id });
    for (;;) {
      const session = (await this.all("sessions", { where: { impersonated_user_id: id }, limit: 1 }))[0];
      if (!session) break;
      await this.operation(async () => {
        if (await this.get("users", { id: session.user_id })) {
          await this.update("sessions", { token: session.token, impersonated_user_id: id }, { impersonated_user_id: null });
        } else await this.remove("sessions", { token: session.token });
      });
    }
    await this.erase("media_files", { owner_id: id }, true);
    await this.operation(async () => {
      const jobId = identity("users", user);
      const job = await this.read(jobId);
      if (job?.table !== "deleting_users") return;
      this.stage(null, jobId);
      for (const key of uniqueKeys("users", job.data)) { await this.read(key); this.stage(null, key); }
    });
  }
  async deleteUser(id: string) {
    const user = await this.operation(async () => {
      const documentId = identity("users", { id });
      const document = await this.read(documentId);
      if (!document) throw new HttpError(404, "Account not found.");
      if (document.table !== "users" && document.table !== "deleting_users") throw new Error("Invalid account deletion record.");
      this.stage({ id: documentId, partition, table: "deleting_users", data: document.data }, documentId);
      return document.data;
    });
    await this.finishDeletion(user);
  }
  async resumeDeletions() {
    const response = await this.container.items.query({
      query: "SELECT * FROM c WHERE c.table = @table", parameters: [{ name: "@table", value: "deleting_users" }],
    }, { partitionKey: partition }).fetchAll();
    for (const document of response.resources) await this.finishDeletion(documentSchema.parse(document).data);
  }
}

export async function connectCosmos(config: Extract<StorageConfig, { provider: "cosmos" }>) {
  const client = new CosmosClient({ endpoint: config.endpoint, key: config.key });
  const container = client.database(config.database).container(config.container);
  try {
    const { resource } = await container.read();
    if (resource?.partitionKey?.paths.length !== 1 || resource.partitionKey.paths[0] !== "/partition") {
      throw new Error("Cosmos container must use the /partition partition key.");
    }
    if (resource.defaultTtl !== -1) throw new Error("Cosmos container must enable item-level TTL with defaultTtl = -1 (records do not expire by default).");
    return new CosmosRecords(container, client);
  } catch (error) { client.dispose(); throw error; }
}
