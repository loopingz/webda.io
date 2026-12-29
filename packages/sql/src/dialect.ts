import { WebdaError } from "@webda/core";

// What a dialect needs to read the patch it applies
export { readPatch } from "@webda/models";
export type { PatchWrites } from "@webda/models";

/** Database connection metadata */
export interface SQLDatabase {
  /**
   * Name
   */
  name: string;
}

/** Minimal SQL client interface compatible with pg.Client, pg.Pool and SQLiteClient */
export interface SQLClient {
  /**
   * Query
   */
  query: (q: string, values?: any[]) => Promise<{ rows: any[]; rowCount: number }>;
  /**
   * Run several statements while no other caller uses the connection, on a client whose statements wait for their turn
   * @param run - the statements, given the client underneath
   * @returns the function result
   */
  withConnection?: <R>(run: (client: SQLClient) => Promise<R>) => Promise<R>;
}

/** Typed result wrapper for SQL queries */
export interface SQLResult<T> {
  /**
   * Rows
   */
  rows: T[];
  /**
   * Row count
   */
  rowCount: number;
}

/** JSON value types a dialect can test for */
export type JSONType = "number" | "string" | "boolean" | "array" | "object";

/**
 * The `@updatedAt` attribute of a model and the date a partial update sets it to
 */
export interface UpdatedAt {
  /** The attribute tagged `@updatedAt` */
  attribute: string;
  /** ISO date of the write */
  date: string;
}

/**
 * Quote a string as a SQL literal: single quotes are doubled so a value can never close the literal. Backslashes
 * stay literal: with `standard_conforming_strings` (PostgreSQL default) and in SQLite, `\\` is not an escape
 * character in '...' strings; only LIKE gives it a meaning.
 * @param value - the string
 * @returns the SQL literal
 */
export function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Binds the values of the condition being rendered, set by {@link bindValues}
 */
let binder: ((value: string) => string) | undefined;

/**
 * A string value of a condition: the placeholder of a new parameter inside {@link bindValues}, a literal outside
 *
 * Every string coming from a query goes through it. {@link sqlString} is for the texts the application wrote (model
 * identifiers, constraint names), which stay readable in the statement.
 * @param value - the string
 * @returns the SQL expression
 */
export function sqlValue(value: string): string {
  return binder ? binder(value) : sqlString(value);
}

/**
 * Render a condition with its string values as parameters: whatever they hold and whatever the settings of the server,
 * they are never read as SQL. Numbers and booleans, which have no quote to close, stay in the statement.
 *
 * Rendering is synchronous, so the values of two statements never mix.
 * @param dialect - the engine syntax
 * @param args - the statement parameters, the values are appended
 * @param render - renders the condition, `toString()` of its expression included
 * @returns the condition
 */
export function bindValues(dialect: Pick<SQLDialect, "placeholder">, args: any[], render: () => string): string {
  const previous = binder;
  binder = value => dialect.placeholder(args.push(value));
  try {
    return render();
  } finally {
    binder = previous;
  }
}

/**
 * Engine syntax for the "one JSON document per row" model of SQLRepository: a `uuid` key column and a `data` JSON
 * column. Paths handed to a dialect are validated (`[A-Za-z0-9_]+` segments) and safe to interpolate.
 *
 * Methods taking `args` push the parameters they bind and refer to them by `args.length`: the caller appends its own
 * parameters afterwards.
 */
export interface SQLDialect {
  /** Clause ordering text in code unit order: `COLLATE "C"` / `COLLATE BINARY` */
  readonly binaryCollation: string;
  /**
   * Text of a key column in the order of its bytes, cheaper to compare than under the collation of the database, on an
   * engine where they differ
   * @param column - the column
   * @returns the expression
   */
  binaryText?(column: string): string;
  /**
   * Positional placeholder of the i-th (1-based) parameter: `$1` / `?1`
   * @param i - the parameter position
   * @returns the placeholder
   */
  placeholder(i: number): string;
  /**
   * The i-th parameter, a JSON text, as a JSON value: `$1::jsonb` / `json(?1)`
   * @param i - the parameter position
   * @returns the expression
   */
  jsonParam(i: number): string;
  /**
   * SQL text of the value at a path, NULL for a missing field and a JSON null
   * @param path - validated segments
   * @returns the expression
   */
  jsonText(path: string[]): string;
  /**
   * JSON value at a path
   * @param path - validated segments
   * @returns the expression
   */
  jsonValue(path: string[]): string;
  /**
   * JSON value at a path, a JSON null folded into SQL NULL (aggregations)
   * @param path - validated segments
   * @returns the expression
   */
  jsonValueOrNull(path: string[]): string;
  /**
   * SQL text of a top-level key: `data->>'k'`
   * @param key - the key
   * @returns the expression
   */
  keyText(key: string): string;
  /**
   * Condition: the JSON value has the type
   * @param json - a JSON value expression
   * @param type - the type
   * @returns the condition
   */
  isType(json: string, type: JSONType): string;
  /**
   * Comparable number of a JSON value known to be a number
   * @param json - a JSON value expression
   * @returns the expression
   */
  asNumber(json: string): string;
  /**
   * Text of a JSON value known to be a string
   * @param json - a JSON value expression
   * @returns the expression
   */
  asString(json: string): string;
  /**
   * Attribute of a typed comparison: the number or boolean, NULL when the field has another type
   * @param text - the text expression of the attribute
   * @param json - the JSON value expression of the attribute
   * @param type - the type of the compared value
   * @returns the expression
   */
  typedAttribute(text: string, json: string, type: "number" | "boolean"): string;
  /**
   * Null-safe `!=`: `IS DISTINCT FROM` / `IS NOT`
   * @param left - left operand
   * @param right - right operand
   * @returns the condition
   */
  distinctFrom(left: string, right: string): string;
  /**
   * Condition: the JSON value is an array holding the value, a string through {@link sqlValue}
   * @param json - a JSON value expression
   * @param value - the value
   * @returns the condition
   */
  contains(json: string, value: string | number | boolean): string;
  /**
   * Case-sensitive LIKE condition on the text (`%` / `_`, `\%` / `\_` literal), the pattern through {@link sqlValue}
   * @param text - the text expression
   * @param pattern - the LIKE pattern
   * @returns the condition
   */
  like(text: string, pattern: string): string;
  /**
   * `CREATE TABLE IF NOT EXISTS` statement of a document table
   * @param table - the table name
   * @returns the statement
   */
  createTable(table: string): string;
  /**
   * Whether a `CREATE ... IF NOT EXISTS` failed because another connection created the same object at the same time: the
   * statement is then run again. Never when the engine does not implement it
   * @param err - the error
   * @returns true when the object exists now
   */
  isCreatedMeanwhile?(err: unknown): boolean;
  /**
   * Whether the engine refused a statement because of a character it cannot store or read: the caller sent it, it is
   * answered with a 400. Never when the engine does not implement it
   * @param err - the error
   * @param statement - the statement
   * @returns true for a refused character
   */
  isRefusedText?(err: unknown, statement: string): boolean;
  /**
   * Whether the error is a primary key / unique violation on insert
   * @param err - the error
   * @returns true for a unique violation
   */
  isUniqueViolation(err: unknown): boolean;
  /**
   * Condition: the row has a `__type` key
   * @returns the condition
   */
  hasStoredType(): string;
  /**
   * The stored type of the row, rewritten through the legacy type map bound at `mapParam` (JSON text)
   * @param mapParam - position of the bound map parameter
   * @returns the expression
   */
  keptType(mapParam: number): string;
  /**
   * The JSON value with `__type` set to the type expression
   * @param json - a JSON value expression
   * @param type - the type expression
   * @returns the expression
   */
  withStoredType(json: string, type: string): string;
  /**
   * The JSON value shallow-merged with the patch (top-level keys replaced); binds what it needs
   * @param json - a JSON value expression
   * @param patch - the patch
   * @param args - the statement parameters
   * @returns the expression
   */
  shallowMerge(json: string, patch: Record<string, any>, args: any[]): string;
  /**
   * The JSON value with a patch applied: its attributes replaced, the nested values named by its paths written with
   * the objects missing on their way, the keys with an undefined value removed; binds what it needs
   * @param json - a JSON value expression
   * @param patch - the patch, its nested values keyed by dotted paths
   * @param args - the statement parameters
   * @returns the expression
   */
  patchDocument(json: string, patch: Record<string, any>, args: any[]): string;
  /**
   * `data` without the top-level attribute; binds what it needs
   * @param attribute - the attribute
   * @param args - the statement parameters
   * @returns the expression
   */
  removeKey(attribute: string, args: any[]): string;
  /**
   * A JSON document expression with the `@updatedAt` attribute of the model set
   * @param expression - the document expression (`data`, or `data` changed by a partial update)
   * @param updated - the attribute and the date of the write, undefined when the model tags none
   * @returns the expression, unchanged without `updated`
   */
  setUpdatedAt(expression: string, updated: UpdatedAt | undefined): string;
  /**
   * `data` with the counters incremented and the `@updatedAt` attribute set; binds the increments
   * @param entries - the counters
   * @param updated - the `@updatedAt` attribute and the date of the write, if the model tags one
   * @param args - the statement parameters
   * @returns the expression
   */
  increment(entries: { property: string; value: number }[], updated: UpdatedAt | undefined, args: any[]): string;
  /**
   * `data` with the item bound at `itemParam` appended to (index undefined) or set at `index` of the top-level array,
   * and the `@updatedAt` attribute set
   * @param attr - the array attribute
   * @param itemParam - position of the bound item (JSON text)
   * @param index - the index, undefined to append
   * @param updated - the `@updatedAt` attribute and the date of the write, if the model tags one
   * @returns the expression
   */
  setCollectionItem(attr: string, itemParam: number, index: number | undefined, updated?: UpdatedAt): string;
  /**
   * `data` with the item at `index` removed from the top-level array, and the `@updatedAt` attribute set
   * @param attr - the array attribute
   * @param index - the index
   * @param updated - the `@updatedAt` attribute and the date of the write, if the model tags one
   * @returns the expression
   */
  removeCollectionItem(attr: string, index: number, updated?: UpdatedAt): string;
  /**
   * Condition: the field of the item at `index` of the top-level array equals the parameter
   * @param attr - the array attribute
   * @param index - the index
   * @param field - the item field
   * @param valueParam - position of the bound value
   * @returns the condition
   */
  collectionItemCondition(attr: string, index: number | undefined, field: string, valueParam: number): string;
  /**
   * `data` with the UPDATE SET assignments applied: missing parents created, existing arrays indexed; binds values
   * @param table - the table name
   * @param assignments - the SET assignments
   * @param args - the statement parameters
   * @returns the expression
   */
  bulkAssign(table: string, assignments: { field: string; value: any }[], args: any[]): string;
  /**
   * Statement stamping `__type` = parameter 1 on the untyped rows of the table
   * @param table - the table name
   * @returns the statement
   */
  backfillTypes(table: string): string;
  /**
   * Statement returning `type`, `n` per stored type (parameter 1 = unreadable label, 2 = untyped label)
   * @param table - the table name
   * @returns the statement
   */
  countStoredTypes(table: string): string;
  /**
   * Condition: the `data` column is a JSON object
   * @returns the condition
   */
  isObjectRow(): string;
  /**
   * Run a read of a client query so that the engine stops it past a delay. An engine without it runs the read as is
   * @param client - the client
   * @param timeout - the delay in milliseconds
   * @param q - the statement
   * @param values - its parameters
   * @returns the result, undefined when the engine stopped the statement
   */
  queryWithin?(
    client: SQLClient,
    timeout: number,
    q: string,
    values: any[]
  ): Promise<{ rows: any[]; rowCount: number } | undefined>;
  /**
   * Decode a JSON column of a result row: the object (pg parses jsonb), parsed text otherwise
   * @param value - the column value
   * @returns the decoded value
   */
  decode(value: any): any;
}

/**
 * Attempts to create an object that other connections create at the same time
 */
const CREATE_ATTEMPTS = 5;

/**
 * Run a `CREATE ... IF NOT EXISTS` statement, again when another instance created the object at the same time
 *
 * The engine can check that the object is missing, then fail because it was just committed.
 * @param client - the client, outside a transaction
 * @param dialect - tells this error from the others
 * @param statement - the statement
 */
export async function createIfMissing(
  client: SQLClient,
  dialect: Pick<SQLDialect, "isCreatedMeanwhile">,
  statement: string
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await client.query(statement);
      return;
    } catch (err) {
      if (attempt === CREATE_ATTEMPTS || !dialect.isCreatedMeanwhile?.(err)) throw err;
    }
  }
}

/**
 * Return the error of a statement for who sent its values
 * @param dialect - tells a refused character from the other errors
 * @param statement - the statement
 * @param err - its error
 * @returns a 400 for a character the engine refuses, the error itself otherwise
 */
export function mapStatementError(
  dialect: Pick<SQLDialect, "isRefusedText">,
  statement: string,
  err: unknown
): unknown {
  return dialect.isRefusedText?.(err, statement)
    ? new WebdaError.BadRequest("A text contains a character that the database cannot store")
    : err;
}
