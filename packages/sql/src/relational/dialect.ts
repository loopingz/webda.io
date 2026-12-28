import type { ColumnPlan, ColumnType, ForeignKeyPlan, IndexPlan, TablePlan } from "@webda/sql-schema";
import type { SQLClient, SQLDialect } from "../dialect.js";
import type { ContractStep } from "./contract.js";

/**
 * One additive change bringing a database closer to a {@link RelationalSchemaPlan}
 */
export type SchemaStep =
  | { kind: "createTable"; table: TablePlan; foreignKeys: ForeignKeyPlan[] }
  | { kind: "addColumn"; table: string; column: ColumnPlan }
  | { kind: "createIndex"; index: IndexPlan; online?: boolean }
  | { kind: "addForeignKey"; foreignKey: ForeignKeyPlan; online?: boolean };

/**
 * How an `online` step (on a table that exists, with rows and traffic) runs: `inside` the DDL transaction under the
 * schema lock, `after` it on its own (`CREATE INDEX CONCURRENTLY`, `VALIDATE CONSTRAINT`), `onFailure` when an
 * `after` statement fails (drop the invalid index)
 */
export interface OnlineStatements {
  /**
   * Inside
   */
  inside: string[];
  /**
   * After
   */
  after: string[];
  /**
   * On failure
   */
  onFailure?: string[];
}

/**
 * A column as the database describes it
 */
export interface LiveColumn {
  /**
   * The engine type mapped back to a plan type, undefined when the dialect does not know the type
   */
  type?: ColumnType;
  /**
   * Whether nullable is enabled
   */
  nullable: boolean;
  /**
   * The engine type name, for messages
   */
  raw: string;
}

/**
 * A table as the database describes it
 */
export interface LiveTable {
  /**
   * Columns
   */
  columns: { [name: string]: LiveColumn };
  /**
   * Names of the indexes of the table
   */
  indexes: Set<string>;
  /**
   * Names of the constraints of the table
   */
  constraints: Set<string>;
  /**
   * Names of the foreign keys added `NOT VALID` and not validated yet (the contract phase validates them)
   */
  unvalidated?: Set<string>;
}

/**
 * The tables of a plan as the database describes them: a planned table absent from `tables` does not exist
 */
export interface LiveSchema {
  /**
   * Tables
   */
  tables: { [name: string]: LiveTable };
}

/**
 * Engine syntax of the relational layout: typed columns from a plan, DDL, introspection and JSON operations on a
 * named JSON column. Column arguments are physical (unquoted) names, quoted by the dialect; paths are validated
 * segments.
 */
export interface RelationalDialect extends SQLDialect {
  /**
   * Foreign keys are declared inside `CREATE TABLE` and none can be added to an existing table (SQLite): the planner
   * then emits no `addForeignKey` step and reports a missing one as drift
   */
  readonly inlineForeignKeys: boolean;
  /**
   * Return the quoted identifier
   * @param identifier - a table, column, index or constraint name
   * @returns the quoted identifier
   */
  quote(identifier: string): string;
  /**
   * Text of a key column that compares as its value once sent back as a parameter, on an engine whose driver converts
   * the values (a date read as a JavaScript one loses its microseconds)
   * @param column - the quoted column
   * @returns the expression
   */
  exactValue?(column: string): string;
  /**
   * Return the DDL type
   * @param type - a plan column type
   * @returns the DDL type
   */
  columnType(type: ColumnType): string;
  /**
   * Render step
   * @param step - a schema change
   * @returns the idempotent statements applying it
   */
  renderStep(step: SchemaStep): string[];
  /**
   * Statements of an `online` step (a table with rows and traffic): the engine may keep the heavy work out of the
   * DDL transaction. Without it, {@link renderStep} runs inside the transaction
   * @param step - a schema change flagged `online`
   * @returns the statements, split
   */
  renderOnlineStep?(step: SchemaStep): OnlineStatements;
  /**
   * Render contract step
   * @param step - a contract step
   * @returns the statements applying it, empty when the engine cannot (reported, never failed)
   */
  renderContractStep?(step: ContractStep): string[];
  /**
   * Describe the tables as the database holds them
   * @param client - the client
   * @param tables - the table names to describe
   * @returns the live schema, without the tables that do not exist
   */
  describeSchema(client: SQLClient, tables: string[]): Promise<LiveSchema>;
  /**
   * Statement serializing DDL across processes, run first inside the DDL transaction
   * @param name - the lock name (the store name)
   * @returns the statement, undefined when the engine needs none
   */
  schemaLock(name: string): string | undefined;
  /**
   * Return the expression as text
   * @param expr - a SQL expression
   * @returns the expression as text
   */
  castText(expr: string): string;
  /**
   * ISO 8601 text of a time column expression: `YYYY-MM-DD` for a `date`, the UTC `...Z` form for a `timestamptz`
   * (what the models store and compare), for `LIKE` and the loose text comparisons
   * @param expr - a SQL expression
   * @param type - the column type (`date` or `timestamptz`)
   * @returns the text
   */
  timeText(expr: string, type: ColumnType): string;
  /**
   * JSON value of a scalar column expression, for aggregations: a time column renders as its ISO 8601 UTC text
   * @param expr - a SQL expression
   * @param type - the column type
   * @returns the JSON value
   */
  toJson(expr: string, type: ColumnType): string;
  /**
   * SQL text of the value at a path of a JSON column, NULL for a missing key and a JSON null
   * @param column - the JSON column
   * @param path - the path inside the column, may be empty
   * @returns the expression
   */
  columnJsonText(column: string, path: string[]): string;
  /**
   * JSON value at a path of a JSON column
   * @param column - the JSON column
   * @param path - the path inside the column, may be empty
   * @returns the expression
   */
  columnJsonValue(column: string, path: string[]): string;
  /**
   * JSON value at a path of a JSON column, a JSON null folded into SQL NULL
   * @param column - the JSON column
   * @param path - the path inside the column, may be empty
   * @returns the expression
   */
  columnJsonValueOrNull(column: string, path: string[]): string;
  /**
   * The JSON column shallow-merged with the patch (top-level keys replaced, a NULL column counts as `{}`); binds
   * what it needs
   * @param column - the JSON column
   * @param patch - the patch
   * @param args - the statement parameters
   * @returns the expression
   */
  columnJsonMerge(column: string, patch: Record<string, unknown>, args: unknown[]): string;
  /**
   * The JSON column without the top-level key bound at `param`
   * @param column - the JSON column
   * @param param - position of the bound key
   * @returns the expression
   */
  columnJsonRemoveKey(column: string, param: number): string;
  /**
   * The JSON column with the value bound at `valueParam` set at the path, missing parents created as objects
   * @param column - the JSON column
   * @param path - validated segments, at least one
   * @param valueParam - position of the bound JSON text
   * @returns the expression
   */
  columnJsonSetPath(column: string, path: string[], valueParam: number): string;
  /**
   * The JSON array column with the item bound at `itemParam` appended (index undefined) or set at `index`
   * @param column - the JSON column
   * @param itemParam - position of the bound JSON text
   * @param index - the index, undefined to append
   * @returns the expression
   */
  columnJsonSetItem(column: string, itemParam: number, index: number | undefined): string;
  /**
   * The JSON array column without the item at `index`
   * @param column - the JSON column
   * @param index - the index
   * @returns the expression
   */
  columnJsonRemoveItem(column: string, index: number): string;
  /**
   * Condition: the field of the item at `index` of the JSON array column equals the parameter
   * @param column - the JSON column
   * @param index - the index
   * @param field - the item field
   * @param valueParam - position of the bound value
   * @returns the condition
   */
  columnJsonItemCondition(column: string, index: number, field: string, valueParam: number): string;
  /**
   * Check whether foreign key violation
   * @param err - an error thrown by the client
   * @returns the violated constraint when the error is a foreign key violation, undefined otherwise
   */
  isForeignKeyViolation(err: unknown): { constraint?: string } | undefined;
  /**
   * Return what a unique violation hit: the table, the constraint or index name when the engine reports it, and
   * @param err - an error thrown by the client
   * @returns what a unique violation hit: the table, the constraint or index name when the engine reports it, and
   *   whether it is the primary key; undefined for any other error
   */
  uniqueViolation(err: unknown): UniqueViolation | undefined;
}

/**
 * A unique violation as a dialect reports it
 */
export interface UniqueViolation {
  /**
   * Table
   */
  table?: string;
  /**
   * Constraint
   */
  constraint?: string;
  /**
   * The columns of the violated index, when the engine names them instead of the index
   */
  columns?: string[];
  /**
   * Whether primary key is enabled
   */
  primaryKey: boolean;
}
