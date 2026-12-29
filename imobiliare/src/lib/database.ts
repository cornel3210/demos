import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Pool, types } from "pg";
import type { StorageConfig } from "./storage-config";

export type Row = Record<string, SQLOutputValue>;
export type Parameters = SQLInputValue[];
export interface Executor {
  all(sql: string, values: Parameters): Promise<Row[]>;
  exec(sql: string): Promise<void>;
}
export interface Driver {
  dialect: "sqlite" | "postgres";
  connection<T>(operation: (connection: Executor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function postgresSql(sql: string) {
  let index = 0;
  return sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/|\?/g,
    token => token === "?" ? `$${++index}` : token);
}
function integer(value: string) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error("Database integer exceeds the supported safe integer range.");
  return parsed;
}

export function createDriver(config: StorageConfig): Driver {
  if (config.provider === "cosmos") throw new Error("Cosmos uses the document persistence layer, not the SQL driver.");
  if (config.provider === "sqlite") {
    mkdirSync(dirname(config.filename), { recursive: true });
    const native = new DatabaseSync(config.filename);
    native.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    let tail: Promise<unknown> = Promise.resolve();
    const executor: Executor = {
      all: async (sql, values) => native.prepare(sql).all(...values),
      exec: async sql => { native.exec(sql); },
    };
    return {
      dialect: "sqlite",
      connection(operation) {
        const next = tail.then(() => operation(executor));
        tail = next.then(() => undefined, () => undefined);
        return next;
      },
      async close() { await tail; native.close(); },
    };
  }
  const pool = new Pool({
    connectionString: config.connectionString, ssl: config.ssl,
    max: config.poolSize, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000,
    types: { getTypeParser: (oid, format) => oid === 20 ? integer : types.getTypeParser(oid, format) },
  });
  pool.on("error", error => console.error("Idle database connection failed", { code: error.name }));
  return {
    dialect: "postgres",
    async connection(operation) {
      const client = await pool.connect();
      try {
        return await operation({
          all: async (sql, values) => (await client.query<Row>(postgresSql(sql), values)).rows,
          exec: async sql => { await client.query(sql); },
        });
      } finally { client.release(); }
    },
    async close() { await pool.end(); },
  };
}

export class Database {
  readonly dialect: Driver["dialect"];
  private readonly scope = new AsyncLocalStorage<Executor>();
  private readonly ready: Promise<void>;
  constructor(private readonly driver: Driver, initialize: (connection: Executor, dialect: Driver["dialect"]) => Promise<void>) {
    this.dialect = driver.dialect;
    this.ready = driver.connection(connection => initialize(connection, driver.dialect));
    // Initialization remains rejected for callers, without an unhandled background rejection.
    void this.ready.catch(() => undefined);
  }
  private async connection<T>(operation: (connection: Executor) => Promise<T>) {
    await this.ready;
    const existing = this.scope.getStore();
    return existing ? operation(existing) : this.driver.connection(operation);
  }
  get inTransaction() { return this.scope.getStore() !== undefined; }
  prepare(sql: string) {
    return {
      all: (...values: Parameters) => this.connection(connection => connection.all(sql, values)),
      get: async (...values: Parameters): Promise<Row | undefined> => (await this.connection(connection => connection.all(sql, values)))[0],
      run: (...values: Parameters) => this.connection(async connection => {
        // RETURNING gives both engines the same affected-row count, including zero.
        const rows = await connection.all(`${sql} RETURNING 1 AS affected`, values);
        return { changes: rows.length };
      }),
    };
  }
  async transaction<T>(operation: (connection: Database) => Promise<T>): Promise<T> {
    if (this.scope.getStore()) throw new Error("Nested database transactions are not supported.");
    return this.connection(async connection => {
      await connection.exec(this.dialect === "sqlite" ? "BEGIN IMMEDIATE" : "BEGIN");
      try {
        const result = await this.scope.run(connection, () => operation(this));
        await connection.exec("COMMIT");
        return result;
      } catch (error) {
        await connection.exec("ROLLBACK");
        throw error;
      }
    });
  }
  async close() {
    try { await this.ready; }
    finally { await this.driver.close(); }
  }
}
