/** What a statement binds: D1, SQLite and Postgres all keep these in TEXT and INTEGER columns alike. */
export type Value = string | number | null;

/** One statement for `Store.batch`, with a value for each `?` in order. */
export type Statement = { sql: string; params: Value[] };

export type Dialect = "sqlite" | "postgres";

export type JSONType = "text" | "integer";

export const SEARCH_MATCHES = ["all", "any"] as const;

/** The words a search looks for: pages that hold every one of them, or any. */
export type TextQuery = { terms: string[]; match: (typeof SEARCH_MATCHES)[number] };

/** A subquery selecting the ids of the artifacts a search may return, with a value for each of its `?`. */
export type Candidates = { sql: string; params: Value[] };

/** An artifact a search found, and words of its text around a match, each match between MATCH_START and MATCH_END. */
export type TextMatch = { artifact_id: string; snippet: string };

/** Private-use characters, which indexed text never holds (src/text_extract.ts). */
export const MATCH_START = "\ue000";
export const MATCH_END = "\ue001";

export const SNIPPET_WORDS = 24;

/**
 * A query in a dialect's syntax: each word quoted, so none is read as an operator, and one of two
 * characters or more also finding the longer words it starts, as `quart` finds quarterly.
 */
export function matchExpression(query: TextQuery, syntax: { quote: string; prefix: string; and: string; or: string }): string {
  const words = query.terms.map((term) => `${syntax.quote}${term.replaceAll(syntax.quote, syntax.quote.repeat(2))}${syntax.quote}${term.length > 1 ? syntax.prefix : ""}`);
  return words.join(query.match === "all" ? syntax.and : syntax.or);
}

/**
 * Where records live: D1 on Cloudflare, SQLite or Postgres anywhere else. Modules reach the database only
 * through this, in the SQL SQLite and Postgres share with `?` placeholders; the few statements that differ
 * are named methods.
 */
export interface Store {
  readonly dialect: Dialect;
  query<T>(sql: string, params?: Value[]): Promise<T[]>;
  first<T>(sql: string, params?: Value[]): Promise<T | null>;
  run(sql: string, params?: Value[]): Promise<{ changes: number }>;
  /** Runs the statements in one transaction, so one that fails undoes the others. */
  batch(statements: Statement[]): Promise<{ changes: number }[]>;
  hasTable(table: string): Promise<boolean>;
  hasColumn(table: string, column: string): Promise<boolean>;
  /** SQL that reads one top-level field of a column holding JSON text, as text or as an integer. */
  jsonValue(column: string, field: string, type: JSONType): string;
  /**
   * SQL that holds when `column` contains the text bound to its `?`, both in lower case. A function, not
   * LIKE: D1 refuses a LIKE pattern over 50 bytes.
   */
  containsText(column: string): string;
  /** A FROM item with one row per element of a column holding a JSON array, each element in its `value` column. */
  jsonElements(column: string): string;
  /** Whether `error` is a write that a unique key on `table` refused. */
  isUniqueViolation(error: unknown, table: string): boolean;
  /**
   * The candidates whose title or text matches, best first, after skipping `offset`. The one search
   * whose SQL is each dialect's own: FTS5 in D1 and SQLite, a tsvector in Postgres.
   */
  searchArtifacts(query: TextQuery, candidates: Candidates, limit: number, offset: number): Promise<TextMatch[]>;
}

export function statement(sql: string, params: Value[] = []): Statement {
  return { sql, params };
}

/** D1 binds at most this many values to one statement. */
export const MAX_BOUND_VALUES = 100;
// WHY: an IN list leaves room for the few other values its statement binds.
export const IN_LIST = 90;

/** A placeholder for each value, for an IN list or a row of VALUES. */
export const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");

export function chunks<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < values.length; start += size) out.push(values.slice(start, start + size));
  return out;
}

/** The rows of the statement `build` makes for each slice of `ids`, which it binds in an IN list, the slices queried at once. */
export async function queryIn<T>(store: Store, ids: Value[], build: (slice: Value[]) => Statement): Promise<T[]> {
  const slices = chunks([...new Set(ids)], IN_LIST).map((slice) => build(slice));
  return (await Promise.all(slices.map(({ sql, params }) => store.query<T>(sql, params)))).flat();
}

/** Rows into `table`, a statement for each run of rows that fits D1's limit on bound values, each ending in `suffix`. */
export function insertRows(table: string, columns: readonly string[], rows: Value[][], suffix = ""): Statement[] {
  return chunks(rows, Math.floor(MAX_BOUND_VALUES / columns.length)).map((batch) =>
    statement(`INSERT INTO ${table} (${columns.join(", ")}) VALUES ${batch.map(() => `(${marks(columns)})`).join(", ")}${suffix}`, batch.flat())
  );
}

/**
 * A person applies each migration after the code that needs it deploys, so code checks for what a
 * migration adds instead of assuming it. Only what exists is cached: until then every check looks again,
 * and the first one after the migration finds it.
 */
export class SchemaProbe {
  private readonly present = new Set<string>();

  constructor(private readonly columnsOf: (table: string) => Promise<string[]>) {}

  hasTable(table: string): Promise<boolean> {
    return this.exists(table);
  }

  hasColumn(table: string, column: string): Promise<boolean> {
    return this.exists(table, column);
  }

  private async exists(table: string, column?: string): Promise<boolean> {
    const key = column === undefined ? table : `${table}.${column}`;
    if (this.present.has(key)) return true;
    if (!/^\w+$/.test(table)) throw new Error(`not a table name: ${table}`);
    const columns = await this.columnsOf(table);
    const found = column === undefined ? columns.length > 0 : columns.includes(column);
    if (found) this.present.add(key);
    return found;
  }
}

export function jsonFieldName(field: string): string {
  if (!/^\w+$/.test(field)) throw new Error(`not a JSON field name: ${field}`);
  return field;
}

/** The statements D1 and bun:sqlite both speak where Postgres differs. */
export const sqliteSQL = {
  /** The columns of a table; none for a table that does not exist. */
  async columns(store: Pick<Store, "query">, table: string): Promise<string[]> {
    const columns = await store.query<{ name: string }>(`PRAGMA table_info(${table})`);
    return columns.map((column) => column.name);
  },
  jsonValue(column: string, field: string): string {
    return `json_extract(${column}, '$.${jsonFieldName(field)}')`;
  },
  containsText(column: string): string {
    return `instr(LOWER(${column}), LOWER(?)) > 0`;
  },
  jsonElements(column: string): string {
    return `json_each(${column})`;
  },
  isUniqueViolation(error: unknown, table: string): boolean {
    return error instanceof Error && error.message.includes(`UNIQUE constraint failed: ${table}.`);
  },
  /** bm25 weighs a match in the title ten times one in the text, as the Postgres twin's A and D weights do. */
  searchArtifacts(store: Pick<Store, "query">, query: TextQuery, candidates: Candidates, limit: number, offset: number): Promise<TextMatch[]> {
    const match = matchExpression(query, { quote: '"', prefix: "*", and: " AND ", or: " OR " });
    const rank = "bm25(artifact_text, 0, 0, 10, 1), artifact_id";
    // WHY: snippet() reads the whole text, so it runs only on the page of matches the inner query picked.
    return store.query<TextMatch>(
      `SELECT artifact_id, snippet(artifact_text, 3, ?, ?, '…', ${SNIPPET_WORDS}) AS snippet FROM artifact_text
       WHERE artifact_text MATCH ? AND rowid IN (
         SELECT rowid FROM artifact_text WHERE artifact_text MATCH ? AND artifact_id IN (${candidates.sql}) ORDER BY ${rank} LIMIT ? OFFSET ?)
       ORDER BY ${rank}`,
      [MATCH_START, MATCH_END, match, match, ...candidates.params, limit, offset]
    );
  }
};
