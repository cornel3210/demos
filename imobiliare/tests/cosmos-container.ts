import type { OperationInput, SqlQuerySpec } from "@azure/cosmos";
import { z } from "zod";
import type { CosmosContainer } from "../src/lib/cosmos-records";
import { rowSchema } from "../src/lib/records";

const documentSchema = z.object({
  id: z.string(), partition: z.string(), table: z.string(), data: rowSchema,
  _etag: z.string(), ttl: z.number().optional(),
});
type Document = z.infer<typeof documentSchema>;

// Models atomic batches and ETags, not Azure connectivity, RU costs, or TTL scheduling.
export class TestCosmosContainer implements CosmosContainer {
  documents = new Map<string, Document>();
  calls = 0;
  maximumBatch = 0;
  failAt = 0;
  failCode = 503;
  queries: string[] = [];
  private version = 0;

  item(id: string, partitionKey: string) {
    return { read: async () => {
      const document = this.documents.get(id);
      if (!document || document.partition !== partitionKey) throw Object.assign(new Error("Not found"), { code: 404 });
      return { resource: structuredClone(document) };
    } };
  }
  private query(spec: SqlQuerySpec, options: { partitionKey: string }) {
    this.queries.push(spec.query);
    return { fetchAll: async () => {
      const parameters = new Map((spec.parameters ?? []).map(parameter => [parameter.name, parameter.value]));
      let documents = [...this.documents.values()].filter(document => document.partition === options.partitionKey);
      const where = spec.query.match(/ WHERE (.*?)(?: ORDER BY|$)/)?.[1];
      if (where) for (const clause of where.split(" AND ")) {
        const table = clause.match(/^c\.table = (@\w+)$/);
        const comparison = clause.match(/^c\.data\["(\w+)"\] (=|<|<=|>) (@\w+)$/);
        const contains = clause.match(/^CONTAINS\(LOWER\(c\.data\["(\w+)"\]\), (@\w+)\)$/);
        if (table) documents = documents.filter(document => document.table === parameters.get(table[1]));
        else if (comparison) {
          const [, field, operator, parameter] = comparison;
          const operand = z.union([z.string(), z.number(), z.null()]).parse(parameters.get(parameter));
          documents = documents.filter(document => {
            const value = document.data[field];
            if (operator === "=") return value === operand;
            if (value === undefined || value === null || operand === null) return false;
            if (operator === "<") return value < operand;
            if (operator === "<=") return value <= operand;
            return value > operand;
          });
        } else if (contains) {
          documents = documents.filter(document => typeof document.data[contains[1]] === "string" &&
            String(document.data[contains[1]]).toLowerCase().includes(String(parameters.get(contains[2]))));
        } else throw new Error(`Unsupported test query clause: ${clause}`);
      }
      const order = spec.query.match(/ ORDER BY c\.data\["(\w+)"\] (ASC|DESC)$/);
      if (order) documents.sort((a, b) => {
        const left = a.data[order[1]], right = b.data[order[1]];
        const comparison = left === right ? 0 : left === null ? -1 : right === null ? 1 : left < right ? -1 : 1;
        return order[2] === "DESC" ? -comparison : comparison;
      });
      const top = spec.query.match(/^SELECT TOP (\d+) /);
      if (top) documents = documents.slice(0, Number(top[1]));
      return { resources: structuredClone(documents) };
    } };
  }
  private async batch(operations: OperationInput[], partitionKey: string) {
    this.calls++;
    this.maximumBatch = Math.max(this.maximumBatch, operations.length);
    if (this.calls === this.failAt) throw Object.assign(new Error("Injected Cosmos outage"), { code: this.failCode });
    if (operations.length > 100) throw new Error("Test batch exceeds service limit.");
    const pending = new Map(this.documents);
    const result: { statusCode: number }[] = [];
    for (const operation of operations) {
      const id = "id" in operation ? operation.id : String(operation.resourceBody.id);
      const existing = pending.get(id);
      let code = 200;
      if (operation.operationType === "Create" && existing) code = 409;
      if (operation.operationType !== "Create" && !existing) code = 404;
      if ("ifMatch" in operation && existing && operation.ifMatch !== existing._etag) code = 412;
      if (code >= 400) return {
        code,
        result: operations.map((_, index) => ({ statusCode: index === result.length ? code : 424 })),
      };
      if (operation.operationType === "Delete") {
        if (!("ifMatch" in operation) || typeof operation.ifMatch !== "string") throw new Error("Deletion must carry an ETag.");
        pending.delete(id);
        code = 204;
      } else if (operation.operationType === "Create" || operation.operationType === "Replace") {
        const document = documentSchema.parse({ ...operation.resourceBody, _etag: String(++this.version) });
        if (document.partition !== partitionKey) throw new Error("Cross-partition test batch.");
        pending.set(id, document);
        code = operation.operationType === "Create" ? 201 : 200;
      } else throw new Error("Unexpected native operation.");
      result.push({ statusCode: code });
    }
    this.documents = pending;
    return { code: 200, result };
  }
  items = {
    query: (spec: SqlQuerySpec, options: { partitionKey: string }) => this.query(spec, options),
    batch: (operations: OperationInput[], partitionKey: string) => this.batch(operations, partitionKey),
  };
}
