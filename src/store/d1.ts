import type { D1Database, D1DatabaseSession } from "../cloudflare.types";
import { SchemaProbe, sqliteSQL, type Candidates, type Statement, type Store, type TextMatch, type TextQuery, type Value } from "./store";

/** Cloudflare D1, through the Worker's binding or a session of it. */
export class D1Store implements Store {
  readonly dialect = "sqlite";
  private readonly schema: SchemaProbe;

  constructor(
    private readonly db: D1Database | D1DatabaseSession,
    schema?: SchemaProbe
  ) {
    this.schema = schema ?? new SchemaProbe((table) => sqliteSQL.columns(this, table));
  }

  /**
   * This database for one request, through a session that starts at the primary: its first query sees every
   * write committed before the request began, so an access check is never behind a revoke, and with read
   * replication on, D1 may answer its later queries from a nearby replica that has caught up that far. It
   * shares this store's schema probe, since what a migration added stays.
   */
  session(): D1Store {
    return "withSession" in this.db && this.db.withSession ? new D1Store(this.db.withSession("first-primary"), this.schema) : this;
  }

  async query<T>(sql: string, params: Value[] = []): Promise<T[]> {
    return (await this.db.prepare(sql).bind(...params).all<T>()).results;
  }

  first<T>(sql: string, params: Value[] = []): Promise<T | null> {
    return this.db.prepare(sql).bind(...params).first<T>();
  }

  async run(sql: string, params: Value[] = []): Promise<{ changes: number }> {
    return { changes: (await this.db.prepare(sql).bind(...params).run()).meta.changes };
  }

  async batch(statements: Statement[]): Promise<{ changes: number }[]> {
    const results = await this.db.batch(statements.map(({ sql, params }) => this.db.prepare(sql).bind(...params)));
    return results.map((result) => ({ changes: result.meta.changes }));
  }

  hasTable(table: string): Promise<boolean> {
    return this.schema.hasTable(table);
  }

  hasColumn(table: string, column: string): Promise<boolean> {
    return this.schema.hasColumn(table, column);
  }

  jsonValue(column: string, field: string): string {
    return sqliteSQL.jsonValue(column, field);
  }

  containsText(column: string): string {
    return sqliteSQL.containsText(column);
  }

  jsonElements(column: string): string {
    return sqliteSQL.jsonElements(column);
  }

  isUniqueViolation(error: unknown, table: string): boolean {
    return sqliteSQL.isUniqueViolation(error, table);
  }

  searchArtifacts(query: TextQuery, candidates: Candidates, limit: number, offset: number): Promise<TextMatch[]> {
    return sqliteSQL.searchArtifacts(this, query, candidates, limit, offset);
  }
}

// WHY: the Worker reads its config on every request; one store per binding keeps what its schema probe found.
const stores = new WeakMap<D1Database, D1Store>();

export function d1Store(db: D1Database): D1Store {
  let store = stores.get(db);
  if (!store) stores.set(db, (store = new D1Store(db)));
  return store;
}
