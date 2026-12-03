import postgres from "postgres";

import {
  jsonFieldName,
  MATCH_END,
  MATCH_START,
  matchExpression,
  SchemaProbe,
  SNIPPET_WORDS,
  type Candidates,
  type JSONType,
  type Statement,
  type Store,
  type TextMatch,
  type TextQuery,
  type Value
} from "./store";

const INT8 = 20;
// WHY: the driver returns bigint, which COUNT and identity columns are, as a string; SQLite returns a number.
export function safeInteger(value: string | number): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new RangeError("Postgres integer exceeds the safe integer range");
  return parsed;
}

const BIGINT_AS_NUMBER = { to: INT8, from: [INT8], serialize: (value: number) => String(safeInteger(value)), parse: safeInteger };

// WHY: an event's id comes from a sequence as its row is inserted, and transactions commit in any order, so a reader
// paging the event log by id could pass an id that commits after it read. Every write that appends to the log, run
// alone or in a batch, takes this lock before anything else and holds it until it commits, so event ids follow commit
// order as they do in SQLite and D1, which write one transaction at a time; taken first, it is never waited on by a
// write holding a row another needs. It is keyed by the events table's oid, so installs sharing a database never wait
// on each other.
const EVENT_ORDER = "SELECT pg_advisory_xact_lock('events'::regclass::oid::bigint)";
const APPENDS_EVENT = /^\s*INSERT\s+INTO\s+events\b/i;

export const PLACEHOLDER_OR_QUOTED = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\?(\d*)/g;

/**
 * Turns each `?` outside quotes and comments into Postgres's numbered `$1`, `$2`, …, so SQL never uses Postgres's
 * `?` operators. SQLite's `?N` becomes `$N`, and as in SQLite a bare `?` after one takes the next number.
 */
export function toPositional(sql: string): string {
  let highest = 0;
  return sql.replace(PLACEHOLDER_OR_QUOTED, (match, number: string | undefined) => {
    if (!match.startsWith("?")) return match;
    highest = number ? Math.max(highest, Number(number)) : highest + 1;
    return `$${number || highest}`;
  });
}

/** The statements Postgres speaks where SQLite differs. */
export const postgresSQL = {
  jsonValue(column: string, field: string, type: JSONType): string {
    const text = `(${column}::jsonb ->> '${jsonFieldName(field)}')`;
    return type === "integer" ? `${text}::bigint` : text;
  },
  containsText(column: string): string {
    return `strpos(LOWER(${column}), LOWER(?)) > 0`;
  },
  jsonElements(column: string): string {
    return `jsonb_array_elements(${column}::jsonb)`;
  },
  isUniqueViolation(error: unknown, table: string): boolean {
    return error instanceof postgres.PostgresError && error.code === "23505" && error.table_name === table;
  },
  searchArtifacts(store: Pick<Store, "query">, query: TextQuery, candidates: Candidates, limit: number, offset: number): Promise<TextMatch[]> {
    const tsquery = matchExpression(query, { quote: "'", prefix: ":*", and: " & ", or: " | " });
    const headline = `StartSel=${MATCH_START}, StopSel=${MATCH_END}, MaxWords=${SNIPPET_WORDS}, MinWords=${SNIPPET_WORDS / 2}`;
    // WHY: ts_headline reads the whole text, so it runs only on the page of matches the inner query picked.
    return store.query<TextMatch>(
      `SELECT ranked.artifact_id, ts_headline('simple', t.body, to_tsquery('simple', ?), ?) AS snippet
       FROM (SELECT t.artifact_id, ts_rank(t.tsv, q) AS rank FROM artifact_text t, to_tsquery('simple', ?) q
             WHERE t.tsv @@ q AND t.artifact_id IN (${candidates.sql}) ORDER BY rank DESC, t.artifact_id LIMIT ? OFFSET ?) ranked
       JOIN artifact_text t ON t.artifact_id = ranked.artifact_id
       ORDER BY ranked.rank DESC, ranked.artifact_id`,
      [tsquery, headline, tsquery, ...candidates.params, limit, offset]
    );
  }
};

export type PostgresOptions = {
  /** Keeps the tables in this schema, which must exist, instead of the database's default. */
  schema?: string;
  /** Connections in the pool. */
  max?: number;
  /** Seconds an unused connection stays open. */
  idleSeconds?: number;
  /** Reads the database's array types on each new connection, as postgres.js does unless told not to. */
  fetchTypes?: boolean;
};

/** Postgres through the postgres package, for an install that brings its own database. */
export class PostgresStore implements Store {
  readonly dialect = "postgres";
  private readonly schema = new SchemaProbe(async (table) => {
    const columns = await this.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?",
      [table]
    );
    return columns.map((column) => column.column_name);
  });

  private constructor(
    private readonly sql: postgres.Sql<{ bigint: number }>,
    private readonly schemaName?: string
  ) {}

  static open(url: string, options: PostgresOptions = {}): PostgresStore {
    return new PostgresStore(
      postgres(url, {
        max: options.max ?? 10,
        idle_timeout: options.idleSeconds ?? 60,
        fetch_types: options.fetchTypes ?? true,
        onnotice: () => {},
        types: { bigint: BIGINT_AS_NUMBER },
        ...(options.schema ? { connection: { search_path: options.schema } } : {})
      }),
      options.schema
    );
  }

  /** Creates the schema the store keeps its tables in, unless it is the default or exists, before a first migration. */
  async createSchema(): Promise<void> {
    if (!this.schemaName) return;
    const schemaName = this.schemaName;
    const schemaExists = async () => (await this.first("SELECT 1 FROM pg_namespace WHERE nspname = ?", [schemaName])) !== null;
    if (await schemaExists()) return;
    try {
      await this.run(`CREATE SCHEMA IF NOT EXISTS ${this.schemaName}`);
    } catch (error) {
      if (!(await schemaExists())) throw error;
    }
  }

  async query<T>(sql: string, params: Value[] = []): Promise<T[]> {
    return [...(await this.sql.unsafe(toPositional(sql), params))] as T[];
  }

  async first<T>(sql: string, params: Value[] = []): Promise<T | null> {
    return (await this.query<T>(sql, params))[0] ?? null;
  }

  async run(sql: string, params: Value[] = []): Promise<{ changes: number }> {
    if (APPENDS_EVENT.test(sql)) return (await this.batch([{ sql, params }]))[0];
    return { changes: (await this.sql.unsafe(toPositional(sql), params)).count };
  }

  async batch(statements: Statement[]): Promise<{ changes: number }[]> {
    return this.sql.begin(async (transaction) => {
      if (statements.some(({ sql }) => APPENDS_EVENT.test(sql))) await transaction.unsafe(EVENT_ORDER);
      const results: { changes: number }[] = [];
      for (const { sql, params } of statements) results.push({ changes: (await transaction.unsafe(toPositional(sql), params)).count });
      return results;
    }) as Promise<{ changes: number }[]>;
  }

  hasTable(table: string): Promise<boolean> {
    return this.schema.hasTable(table);
  }

  hasColumn(table: string, column: string): Promise<boolean> {
    return this.schema.hasColumn(table, column);
  }

  jsonValue(column: string, field: string, type: JSONType): string {
    return postgresSQL.jsonValue(column, field, type);
  }

  containsText(column: string): string {
    return postgresSQL.containsText(column);
  }

  jsonElements(column: string): string {
    return postgresSQL.jsonElements(column);
  }

  isUniqueViolation(error: unknown, table: string): boolean {
    return postgresSQL.isUniqueViolation(error, table);
  }

  searchArtifacts(query: TextQuery, candidates: Candidates, limit: number, offset: number): Promise<TextMatch[]> {
    return postgresSQL.searchArtifacts(this, query, candidates, limit, offset);
  }

  /** Runs a migration file, which may hold several statements, and records its name, in one transaction. */
  async applyMigration(name: string, script: string, at: string): Promise<boolean> {
    try {
      await this.sql.begin(async (transaction) => {
        await transaction.unsafe("INSERT INTO _migrations (name, applied_at) VALUES ($1, $2)", [name, at]);
        await transaction.unsafe(script);
      });
      return true;
    } catch (error) {
      if (this.isUniqueViolation(error, "_migrations")) return false;
      throw error;
    }
  }

  close(): Promise<void> {
    return this.sql.end();
  }
}
