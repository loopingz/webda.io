import type { ColumnPlan, TablePlan } from "@webda/sql-schema";
import { sqlString } from "../dialect.js";
import type { RelationalDialect } from "./dialect.js";
import type { RelationHop } from "./mapping.js";

const COLUMN_SENTINEL = "__webda_col_ref__";

/**
 * Quote a table-qualified column reference (`"alias"."column"`)
 * @param dialect - the relational SQL dialect
 * @param alias - the table name or alias
 * @param column - the physical column name
 * @returns the quoted qualified column reference
 */
export function qualifyColumn(dialect: RelationalDialect, alias: string, column: string): string {
  return `${dialect.quote(alias)}.${dialect.quote(column)}`;
}

/**
 * Render the SQL text expression of a JSON column path, optionally qualified with a table alias
 * @param dialect - the relational SQL dialect
 * @param alias - the table name or alias, undefined to keep the column unqualified
 * @param column - the physical JSON column name
 * @param path - validated path segments inside the JSON column
 * @returns the SQL text expression
 */
export function qualifyJsonText(
  dialect: RelationalDialect,
  alias: string | undefined,
  column: string,
  path: string[]
): string {
  if (!alias) {
    return dialect.columnJsonText(column, path);
  }
  return dialect
    .columnJsonText(COLUMN_SENTINEL, path)
    .split(dialect.quote(COLUMN_SENTINEL))
    .join(qualifyColumn(dialect, alias, column));
}

/**
 * Render the SQL JSON value expression of a JSON column path, optionally qualified with a table alias
 * @param dialect - the relational SQL dialect
 * @param alias - the table name or alias, undefined to keep the column unqualified
 * @param column - the physical JSON column name
 * @param path - validated path segments inside the JSON column
 * @returns the SQL JSON value expression
 */
export function qualifyJsonValue(
  dialect: RelationalDialect,
  alias: string | undefined,
  column: string,
  path: string[]
): string {
  if (!alias) {
    return dialect.columnJsonValue(column, path);
  }
  return dialect
    .columnJsonValue(COLUMN_SENTINEL, path)
    .split(dialect.quote(COLUMN_SENTINEL))
    .join(qualifyColumn(dialect, alias, column));
}

/**
 * Render the SQL JSON value expression (folding JSON null to SQL NULL), optionally qualified with a table alias
 * @param dialect - the relational SQL dialect
 * @param alias - the table name or alias, undefined to keep the column unqualified
 * @param column - the physical JSON column name
 * @param path - validated path segments inside the JSON column
 * @returns the SQL JSON value expression
 */
export function qualifyJsonValueOrNull(
  dialect: RelationalDialect,
  alias: string | undefined,
  column: string,
  path: string[]
): string {
  if (!alias) {
    return dialect.columnJsonValueOrNull(column, path);
  }
  return dialect
    .columnJsonValueOrNull(COLUMN_SENTINEL, path)
    .split(dialect.quote(COLUMN_SENTINEL))
    .join(qualifyColumn(dialect, alias, column));
}

/**
 * Resolve the physical target primary key column name matching a reference column
 * @param targetTable - the referenced table plan
 * @param sourceColumn - the reference column on the source table
 * @param index - position of the column within a composite reference
 * @returns the physical column name on `targetTable`
 */
export function targetKeyColumn(targetTable: TablePlan, sourceColumn: ColumnPlan, index: number): string {
  if (sourceColumn.keyPart) {
    const found = targetTable.columns.find(c => c.field === sourceColumn.keyPart && c.role !== "extra");
    if (found) {
      return found.name;
    }
  }
  return targetTable.primaryKey[index];
}

/**
 * Build the `__type` discriminator condition restricting rows of a joined or correlated table to the target model and
 * its subclasses, or `undefined` when every row of the table already qualifies
 * @param dialect - the relational SQL dialect
 * @param alias - the table alias in the query
 * @param typeColumn - physical name of the `__type` column
 * @param targetTable - the target table plan
 * @param targetTypes - model identifiers accepted for the target
 * @param targetUntyped - whether untyped rows (`NULL` or `''`) belong to the target
 * @returns the SQL condition, or `undefined` when unnecessary
 */
export function typeCondition(
  dialect: RelationalDialect,
  alias: string,
  typeColumn: string,
  targetTable: TablePlan,
  targetTypes: string[],
  targetUntyped: boolean
): string | undefined {
  if (targetUntyped && targetTypes.length === targetTable.models.length) {
    return undefined;
  }
  const col = qualifyColumn(dialect, alias, typeColumn);
  const parts: string[] = [];
  if (targetTypes.length) {
    parts.push(`lower(${col}) IN (${targetTypes.map(t => sqlString(t.toLowerCase())).join(", ")})`);
  }
  if (targetUntyped) {
    parts.push(`${col} IS NULL`, `${col} = ''`);
  }
  return parts.length ? `(${parts.join(" OR ")})` : "FALSE";
}

/**
 * One planned `LEFT JOIN` emitted for a relation hop
 */
export interface PlannedJoin {
  /**
   * Dotted hop chain key used for deduplication (e.g. `author`, `author.org`)
   */
  key: string;
  /**
   * Alias of the joined table (e.g. `__r0`, `__r1`)
   */
  alias: string;
  /**
   * Source alias being joined from (base table name or a previous join alias)
   */
  sourceAlias: string;
  /**
   * The relation hop
   */
  hop: RelationHop;
}

/**
 * Per-query planner that allocates and deduplicates `LEFT JOIN` clauses across `WHERE` and `ORDER BY`
 */
export class JoinPlanner {
  /**
   * Planned joins indexed by hop chain key
   */
  private readonly byKey = new Map<string, PlannedJoin>();
  /**
   * Planned joins in dependency order
   */
  private readonly list: PlannedJoin[] = [];

  /**
   * Create a new JoinPlanner instance
   * @param baseTable - physical name of the base table
   * @param dialect - the relational SQL dialect
   */
  constructor(
    readonly baseTable: string,
    private readonly dialect: RelationalDialect
  ) {}

  /**
   * Ensure every hop in the chain has a planned `LEFT JOIN`, reusing existing aliases for shared prefixes
   * @param hops - the relation hops from the base table
   * @returns the alias of the final hop's table
   */
  ensureHops(hops: RelationHop[]): string {
    let sourceAlias = this.baseTable;
    let chainKey = "";
    for (const hop of hops) {
      chainKey = chainKey ? `${chainKey}.${hop.attribute}` : hop.attribute;
      let planned = this.byKey.get(chainKey);
      if (!planned) {
        planned = {
          key: chainKey,
          alias: `__r${this.list.length}`,
          sourceAlias,
          hop
        };
        this.byKey.set(chainKey, planned);
        this.list.push(planned);
      }
      sourceAlias = planned.alias;
    }
    return sourceAlias;
  }

  /**
   * Whether any join has been planned
   * @returns true when at least one `LEFT JOIN` is needed
   */
  get hasJoins(): boolean {
    return this.list.length > 0;
  }

  /**
   * Return the planned joins in emission order
   * @returns the planned joins
   */
  get joins(): readonly PlannedJoin[] {
    return this.list;
  }

  /**
   * Render all planned `LEFT JOIN` clauses as a SQL fragment (empty string when no joins)
   * @returns the SQL `LEFT JOIN` clauses, prefixed with a leading space when non-empty
   */
  toSQL(): string {
    if (!this.list.length) {
      return "";
    }
    return this.list
      .map(join => {
        const { hop, sourceAlias, alias } = join;
        const on = hop.sourceColumns.map(
          (col, i) =>
            `${qualifyColumn(this.dialect, sourceAlias, col.name)} = ${qualifyColumn(this.dialect, alias, targetKeyColumn(hop.targetTable, col, i))}`
        );
        const typed = typeCondition(
          this.dialect,
          alias,
          hop.targetMapping.typeColumn,
          hop.targetTable,
          hop.targetTypes,
          hop.targetUntyped
        );
        if (typed) {
          on.push(typed);
        }
        return ` LEFT JOIN ${this.dialect.quote(hop.targetTable.name)} AS ${this.dialect.quote(alias)} ON (${on.join(" AND ")})`;
      })
      .join("");
  }
}
