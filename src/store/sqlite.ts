import { Database } from "bun:sqlite";

import { SchemaProbe, sqliteSQL, type Candidates, type Statement, type Store, type TextMatch, type TextQuery, type Value } from "./store";

/** SQLite through bun:sqlite: a file for an install on one box, or memory for tests. */
export class SQLiteStore implements Store {
  readonly dialect = "sqlite";
  private readonly schema = new SchemaProbe((table) => sqliteSQL.columns(this, table));

  constructor(readonly db: Database) {}

  /** Opens the database at `path`, creating it if need be, with foreign keys enforced as D1 enforces them. */
  static open(path: string): SQLiteStore {
    const db = new Database(path, { create: true });
    db.exec("PRAGMA foreign_keys = ON");
    // WHY: the server and a migration or CLI command can open the same file at once.
    db.exec("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
    return new SQLiteStore(db);
  }

  // WHY: prepare, not bun:sqlite's cached query(): a cached `SELECT *` keeps the columns it first saw, and
  // would go on missing what a migration adds while the server runs.
  async query<T>(sql: string, params: Value[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[];
  }

  async first<T>(sql: string, params: Value[] = []): Promise<T | null> {
    return (this.db.prepare(sql).get(...params) as T | null) ?? null;
  }

  async run(sql: string, params: Value[] = []): Promise<{ changes: number }> {
    return { changes: this.db.prepare(sql).run(...params).changes };
  }

  async batch(statements: Statement[]): Promise<{ changes: number }[]> {
    return this.db.transaction(() => statements.map(({ sql, params }) => ({ changes: this.db.prepare(sql).run(...params).changes })))();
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

  /** Runs a migration file, which may hold several statements, and records its name, in one transaction. */
  async applyMigration(name: string, script: string, at: string): Promise<boolean> {
    try {
      this.db.transaction(() => {
        this.db.prepare("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)").run(name, at);
        this.db.exec(script);
      })();
      return true;
    } catch (error) {
      if (this.isUniqueViolation(error, "_migrations")) return false;
      throw error;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
