import {
  AlreadyExistsError,
  ModelNotFoundError,
  NotANumberError,
  StoreNotFoundError,
  UpdateConditionFailError,
  WebdaError,
  useApplication,
  withStoredForm
} from "@webda/core";
import type { ModelClass } from "@webda/core";
import { decodePrimaryKey, encodePrimaryKey, foldPaths, hasPaths, keyToken, readPatch } from "@webda/models";
import * as WebdaQL from "@webda/ql";
import { KEY_COLUMN, referenceIdentifier } from "@webda/sql-schema";
import type {
  ColumnPlan,
  ColumnType,
  ModelReference,
  RelationPlan,
  RelationalSchemaPlan,
  TablePlan
} from "@webda/sql-schema";
import { SQLComparisonExpression } from "../comparison.js";
import { mapStatementError, sqlString, sqlValue } from "../dialect.js";
import type { SQLClient } from "../dialect.js";
import { SQLRepository } from "../repository.js";
import { SQLColumnComparisonExpression, SQLConditionExpression } from "./comparison.js";
import type { RelationalDialect, UniqueViolation } from "./dialect.js";
import {
  JoinPlanner,
  qualifyColumn,
  qualifyJsonText,
  qualifyJsonValue,
  qualifyJsonValueOrNull,
  targetKeyColumn,
  typeCondition
} from "./joins.js";
import { MAX_RELATION_DEPTH, TableMapping } from "./mapping.js";
import type { AttributeTarget, JunctionWrite, MappedSource, RelationHop, RowWrite } from "./mapping.js";
import type { Transact } from "./transaction.js";

/**
 * Synchronous per-statement context shared across filter, ORDER BY, SELECT and pagination rendering
 */
interface QueryContext {
  /**
   * Join planner when the statement accepts `LEFT JOIN` (`SELECT` / `COUNT`), undefined for `DELETE` / `UPDATE`
   */
  planner?: JoinPlanner;
  /**
   * Whether base-table column references must be qualified with `"base_table"."col"` to prevent ambiguity
   */
  qualifyBase: boolean;
  /**
   * Counter for unique correlated subquery aliases (`__e0`, `__e1`, ...)
   */
  existsCount: number;
}

/**
 * Check whether subclass of
 * @param type - a model identifier
 * @param model - another model identifier
 * @returns whether the application declares the model as an ancestor of the type
 */
export function isSubclassOf(type: string, model: string): boolean {
  const ancestors: ModelReference[] = (useApplication().getModels()[type] as any)?.Metadata?.Ancestors ?? [];
  return ancestors.some(ancestor => referenceIdentifier(ancestor) === model);
}

/**
 * What a relational store gives a repository
 */
export interface RelationalRepositoryOptions {
  /**
   * Plan
   */
  plan: RelationalSchemaPlan;
  /**
   * Table
   */
  table: TablePlan;
  /**
   * The client, or a function returning the store's current one
   */
  client: SQLClient | (() => SQLClient | undefined);
  /**
   * Runs statements in one transaction on one connection
   */
  transact: Transact;
  /**
   * Dialect
   */
  dialect: RelationalDialect;
  /**
   * Separator
   */
  separator?: string;
  /**
   * Prepare
   */
  prepare?: () => Promise<void>;
}

/**
 * Repository of a model stored in a typed table: one column per field, foreign keys for the links, junction tables
 * for the link collections, the unknown properties in the extra JSON column
 *
 * Every statement names its columns from the plan projection of the written model, so a database shared by several
 * application versions keeps the columns a version does not know.
 */
export class RelationalRepository<T extends ModelClass> extends SQLRepository<T> {
  /**
   * Unrelated models have their own table: a record of another one never holds the key of a framework record
   * @override
   */
  protected readonly secondKeys: boolean = false;

  /**
   * Mapping
   */
  readonly mapping: TableMapping;
  /**
   * Transact
   */
  protected readonly transact: Transact;
  /**
   * Active synchronous query rendering context (joins, base qualification, subquery alias counter)
   */
  private queryContext?: QueryContext;

  /**
   * Create a new RelationalRepository instance
   * @param model - the model class
   * @param pks - primary key field names
   * @param options - the plan, the table and the connection
   */
  constructor(model: T, pks: string[], options: RelationalRepositoryOptions) {
    super(
      model,
      pks,
      options.client,
      options.table.name,
      options.separator,
      options.prepare,
      options.table.root,
      options.dialect
    );
    this.mapping = new TableMapping(options.plan, options.table, (type, model) => isSubclassOf(type, model));
    this.transact = options.transact;
  }

  /**
   * Quote the relational table identifier so reserved SQL keywords are safe in query builders
   * @returns quoted table name
   */
  protected tableRef(): string {
    return this.q(this.table);
  }

  /**
   * Get the engine syntax
   * @returns the engine syntax
   */
  protected get sql(): RelationalDialect {
    return this.dialect as RelationalDialect;
  }

  /**
   * Return the quoted identifier
   * @param name - a column or table name
   * @returns the quoted identifier
   */
  protected q(name: string): string {
    return this.sql.quote(name);
  }

  /**
   * The store owns the DDL
   * @override
   */
  async setupTable(): Promise<void> {}

  /**
   * Typed rows are always stamped
   * @override
   */
  async backfillTypes(): Promise<number> {
    return 0;
  }

  /**
   * Return the description of the attribute, for messages
   * @param attribute - a WebdaQL attribute
   * @returns the description of the attribute, for messages
   */
  protected attributeName(attribute: string[]): string {
    return `${this.modelIdentifier()}.${attribute.join(".")}`;
  }

  /**
   * Run synchronous SQL rendering inside a scoped {@link QueryContext}
   * @param useJoins - whether the statement supports `LEFT JOIN` clauses
   * @param fn - the synchronous SQL builder callback
   * @returns the callback result
   */
  protected withQueryContext<R>(useJoins: boolean, fn: (ctx: QueryContext) => R): R {
    const previous = this.queryContext;
    const ctx: QueryContext = {
      planner: useJoins ? new JoinPlanner(this.table, this.sql) : undefined,
      qualifyBase: false,
      existsCount: 0
    };
    this.queryContext = ctx;
    try {
      return fn(ctx);
    } finally {
      this.queryContext = previous;
    }
  }

  /**
   * Allocate the next unique alias for a correlated `EXISTS` subquery table (`__e0`, `__e1`, ...)
   * @returns the unquoted alias
   */
  protected nextExistsAlias(): string {
    return `__e${this.queryContext!.existsCount++}`;
  }

  /**
   * Return a base-table column reference, qualified with the table name whenever joins are present
   * @param column - physical column name on the base table
   * @returns the quoted (and possibly qualified) column reference
   */
  protected qualifyBaseColumn(column: string): string {
    return this.queryContext?.qualifyBase ? qualifyColumn(this.sql, this.table, column) : this.q(column);
  }

  /** @override */
  protected override checkPath(attribute: string[]): string[] {
    if (!attribute.length) {
      throw new WebdaError.BadRequest(`Invalid attribute path: ${JSON.stringify(attribute)}`);
    }
    return super.checkPath(attribute);
  }

  /**
   * Reject an attribute target that cannot be used as a scalar SQL value expression
   * @param path - full attribute path, for error messages
   * @param target - the resolved non-scalar target
   * @returns never
   * @throws WebdaError.BadRequest always
   */
  protected rejectTarget(path: string[], target: AttributeTarget): never {
    switch (target.kind) {
      case "junction":
        throw new WebdaError.BadRequest(
          `${this.attributeName(path)} is a link collection stored in ${target.table.name}: query the junction instead`
        );
      case "reference":
        throw new WebdaError.BadRequest(`${this.attributeName(path)} references a composite key: compare it instead`);
      case "mapped":
        throw new WebdaError.BadRequest(
          `${this.attributeName(path)} is read from ${target.source.relation.target}: query that model instead`
        );
      case "related":
        throw new WebdaError.BadRequest(
          `${this.attributeName(path)} traverses a relation and cannot be used in this statement`
        );
      default:
        throw new WebdaError.BadRequest(`${this.attributeName(path)} is not a stored field`);
    }
  }

  /**
   * Where an attribute lives, refusing what no statement can reach
   * @param path - the validated attribute path
   * @returns the target: a column, a JSON path or the extra column path
   * @throws WebdaError.BadRequest for a junction attribute, a composite reference, a filled `ModelsMapped`, a
   *   related path or an unknown attribute
   */
  protected target(
    path: string[]
  ): Extract<AttributeTarget, { kind: "column" }> | Extract<AttributeTarget, { kind: "json" | "extra" }> {
    const target = this.mapping.resolve(path);
    switch (target.kind) {
      case "column":
      case "json":
      case "extra":
        return target;
      default:
        return this.rejectTarget(path, target);
    }
  }

  /** @override */
  computesAttribute(attribute: string): boolean {
    return this.mapping.mapped().has(attribute);
  }

  /** @override */
  protected fieldText(field: string): string {
    return this.mapExpressionAttribute(field.split("."));
  }

  /** @override */
  protected typeText(): string {
    return this.qualifyBaseColumn(this.mapping.typeColumn);
  }

  /** @override */
  protected keyColumns(): string[] {
    return this.mapping.primaryKey.map(c => this.qualifyBaseColumn(c));
  }

  /** @override */
  mapExpressionAttribute(attribute: string[]): string {
    const path = this.checkPath(attribute);
    const resolved = this.mapping.resolve(path);
    const ctx = this.queryContext;
    if (resolved.kind === "related") {
      if (!ctx?.planner) {
        return this.rejectTarget(path, resolved);
      }
      const leafPath = path.slice(resolved.hops.length);
      const alias = ctx.planner.ensureHops(resolved.hops);
      if (resolved.target.kind === "column") {
        if (leafPath.length > 1) {
          throw new WebdaError.BadRequest(
            `${this.attributeName(path)}: ${resolved.target.column.name} is not a JSON column`
          );
        }
        return qualifyColumn(this.sql, alias, resolved.target.column.name);
      }
      if (resolved.target.kind === "json" || resolved.target.kind === "extra") {
        return qualifyJsonText(this.sql, alias, resolved.target.column.name, resolved.target.path);
      }
      return this.rejectTarget(path, resolved.target);
    }
    const target = this.target(path);
    if (target.kind === "column") {
      if (path.length > 1) {
        throw new WebdaError.BadRequest(`${this.attributeName(path)}: ${target.column.name} is not a JSON column`);
      }
      return this.qualifyBaseColumn(target.column.name);
    }
    return qualifyJsonText(this.sql, ctx?.qualifyBase ? this.table : undefined, target.column.name, target.path);
  }

  /**
   * Sort expressions of an attribute: its column, a text in code unit order, or the keys of a JSON value
   * @param field - dotted path
   * @returns the sort expressions
   */
  protected sortKeys(field: string): string[] {
    const path = this.checkPath(field.split("."));
    const resolved = this.mapping.resolve(path);
    const ctx = this.queryContext;
    if (resolved.kind === "related") {
      if (!ctx?.planner) {
        this.rejectTarget(path, resolved);
      }
      const leafPath = path.slice(resolved.hops.length);
      const alias = ctx!.planner!.ensureHops(resolved.hops);
      if (resolved.target.kind === "column") {
        const col = qualifyColumn(this.sql, alias, resolved.target.column.name);
        if (leafPath.length > 1) {
          throw new WebdaError.BadRequest(
            `${this.attributeName(path)}: ${resolved.target.column.name} is not a JSON column`
          );
        }
        return [
          ["text", "varchar"].includes(resolved.target.column.type.kind)
            ? `${col} ${this.dialect.binaryCollation}`
            : col
        ];
      }
      if (resolved.target.kind === "json" || resolved.target.kind === "extra") {
        return this.valueSortKeys(
          qualifyJsonValueOrNull(this.sql, alias, resolved.target.column.name, resolved.target.path)
        );
      }
      this.rejectTarget(path, resolved.target);
    }
    const target = this.target(path);
    if (target.kind !== "column" || target.column.type.kind === "json") {
      return this.valueSortKeys(this.jsonPath(field));
    }
    if (path.length > 1) {
      throw new WebdaError.BadRequest(`${this.attributeName(path)}: ${target.column.name} is not a JSON column`);
    }
    const column = this.qualifyBaseColumn(target.column.name);
    return [
      ["text", "varchar"].includes(target.column.type.kind) ? `${column} ${this.dialect.binaryCollation}` : column
    ];
  }

  /** @override */
  mapJsonAttribute(attribute: string[]): string {
    const path = this.checkPath(attribute);
    const target = this.target(path);
    if (target.kind === "column") {
      return this.sql.toJson(this.qualifyBaseColumn(target.column.name), target.column.type);
    }
    return qualifyJsonValue(
      this.sql,
      this.queryContext?.qualifyBase ? this.table : undefined,
      target.column.name,
      target.path
    );
  }

  /** @override */
  protected jsonPath(path: string): string {
    const segments = this.checkPath(path.split("."));
    const target = this.target(segments);
    if (target.kind === "column") {
      return this.sql.toJson(this.qualifyBaseColumn(target.column.name), target.column.type);
    }
    return qualifyJsonValueOrNull(
      this.sql,
      this.queryContext?.qualifyBase ? this.table : undefined,
      target.column.name,
      target.path
    );
  }

  /**
   * Walk a query's filter and ORDER BY clauses to pre-register every `LEFT JOIN` hop so base-table qualification is
   * known before any SQL clause is emitted
   * @param planner - the per-query join planner
   * @param filter - the filter expression
   * @param orderBy - optional ORDER BY clauses
   */
  protected planQueryJoins(planner: JoinPlanner, filter: WebdaQL.Expression, orderBy?: WebdaQL.OrderBy[]): void {
    const visit = (expr: WebdaQL.Expression): void => {
      if (expr instanceof WebdaQL.LogicalExpression) {
        for (const child of expr.children) {
          visit(child);
        }
      } else if (expr instanceof WebdaQL.ComparisonExpression) {
        const path = this.checkPath(expr.attribute);
        const resolved = this.mapping.resolve(path);
        if (resolved.kind === "related") {
          planner.ensureHops(resolved.hops);
        }
      }
    };
    visit(filter);
    for (const clause of orderBy ?? []) {
      const path = this.checkPath(clause.field.split("."));
      const resolved = this.mapping.resolve(path);
      if (resolved.kind === "related") {
        planner.ensureHops(resolved.hops);
      }
    }
  }

  /** @override */
  protected override filterSQL(filter: WebdaQL.Expression, args: any[]): string {
    if (this.queryContext) {
      return super.filterSQL(filter, args);
    }
    return this.withQueryContext(false, () => super.filterSQL(filter, args));
  }

  /**
   * A comparison on a typed column renders for its type, on a link collection as a sub-query on its junction, on a
   * composite reference on its key parts, on a related path via `LEFT JOIN` or correlated `EXISTS`, and on a mapped
   * reverse relation (`OneToMany` / `ModelsMapped`) via correlated `EXISTS`; everything else is the JSON translation
   * @override
   */
  duplicateExpression(expression: WebdaQL.Expression): WebdaQL.Expression {
    if (!this.queryContext) {
      return this.withQueryContext(false, () => this.duplicateExpression(expression));
    }
    if (expression instanceof WebdaQL.ComparisonExpression) {
      const path = this.checkPath(expression.attribute);
      const resolved = this.mapping.resolve(path);
      const baseAlias = this.queryContext.qualifyBase ? this.table : undefined;
      return this.renderTargetComparison(
        baseAlias,
        this.mapping,
        path,
        path,
        resolved,
        expression,
        0,
        this.queryContext.planner
      );
    }
    return super.duplicateExpression(expression);
  }

  /**
   * Render a WebdaQL comparison against a resolved {@link AttributeTarget} on either the base table, a joined table
   * alias, or a correlated subquery alias
   * @param alias - table alias to qualify columns with, undefined for an unqualified base table
   * @param mapping - mapping of the table represented by `alias`
   * @param localPath - path segments relative to `mapping`
   * @param fullPath - full attribute path from the root model, for error messages
   * @param resolved - resolved target on `mapping`
   * @param expression - the comparison expression
   * @param depth - current relation hop depth
   * @param joinPlanner - active join planner when `LEFT JOIN` is permitted, undefined inside `EXISTS` or `DELETE`/`UPDATE`
   * @returns the translated SQL expression
   */
  protected renderTargetComparison(
    alias: string | undefined,
    mapping: TableMapping,
    localPath: string[],
    fullPath: string[],
    resolved: AttributeTarget,
    expression: WebdaQL.ComparisonExpression,
    depth: number,
    joinPlanner: JoinPlanner | undefined
  ): WebdaQL.Expression {
    switch (resolved.kind) {
      case "column": {
        if (localPath.length > 1) {
          throw new WebdaError.BadRequest(
            `${this.attributeName(fullPath)}: ${resolved.column.name} is not a JSON column`
          );
        }
        const col = alias ? qualifyColumn(this.sql, alias, resolved.column.name) : this.q(resolved.column.name);
        return this.columnComparison(col, resolved.column.type, expression);
      }
      case "json":
      case "extra":
        return this.jsonComparison(resolved.column.name, resolved.path, expression, alias);
      case "reference":
        return this.referenceComparison(localPath, resolved, expression, alias, fullPath);
      case "junction":
        return this.junctionComparison(localPath, resolved, expression, alias ?? this.table, mapping.table, fullPath);
      case "related":
        return this.relatedComparison(alias, localPath, fullPath, resolved, expression, depth, joinPlanner);
      case "mapped":
        return this.mappedComparison(alias, mapping, localPath, fullPath, resolved, expression, depth);
      default:
        return this.rejectTarget(fullPath, resolved);
    }
  }

  /**
   * Render a comparison across one or more `BelongTo` / `RelateTo` relation hops, using `LEFT JOIN` when a
   * {@link JoinPlanner} is active (`query` / `count`) or a correlated `EXISTS` subquery otherwise (`deleteMany` /
   * `updateMany` / nested subqueries)
   * @param ownerAlias - source table alias, undefined for the base table
   * @param localPath - path segments starting at the first hop
   * @param fullPath - full attribute path from the root model, for error messages
   * @param resolved - the resolved `related` target
   * @param expression - the comparison expression
   * @param depth - current relation hop depth before `resolved.hops`
   * @param joinPlanner - active join planner when `LEFT JOIN` is permitted
   * @returns the translated SQL expression
   */
  protected relatedComparison(
    ownerAlias: string | undefined,
    localPath: string[],
    fullPath: string[],
    resolved: Extract<AttributeTarget, { kind: "related" }>,
    expression: WebdaQL.ComparisonExpression,
    depth: number,
    joinPlanner: JoinPlanner | undefined
  ): WebdaQL.Expression {
    const { hops, target } = resolved;
    const leafMapping = hops[hops.length - 1].targetMapping;
    const leafPath = localPath.slice(hops.length);
    const nextDepth = depth + hops.length;
    if (joinPlanner) {
      const targetAlias = joinPlanner.ensureHops(hops);
      return this.renderTargetComparison(
        targetAlias,
        leafMapping,
        leafPath,
        fullPath,
        target,
        expression,
        nextDepth,
        undefined
      );
    }
    return this.relatedExists(ownerAlias ?? this.table, hops, leafPath, fullPath, target, expression, nextDepth);
  }

  /**
   * Render a chain of `BelongTo` / `RelateTo` hops as a correlated `EXISTS` (or `NOT EXISTS` for `IS NULL`) subquery
   * @param ownerAlias - alias of the outer table holding the first hop's foreign key
   * @param hops - relation hops to traverse inside the subquery
   * @param leafPath - path segments on the final hop's table
   * @param fullPath - full attribute path from the root model, for error messages
   * @param target - target resolved on the final hop's table
   * @param expression - the comparison expression
   * @param nextDepth - hop depth reached at the final hop
   * @returns the correlated subquery expression
   */
  protected relatedExists(
    ownerAlias: string,
    hops: RelationHop[],
    leafPath: string[],
    fullPath: string[],
    target: AttributeTarget,
    expression: WebdaQL.ComparisonExpression,
    nextDepth: number
  ): WebdaQL.Expression {
    const aliases = hops.map(() => this.nextExistsAlias());
    const [firstHop, ...restHops] = hops;
    const firstAlias = aliases[0];
    let from = `${this.q(firstHop.targetTable.name)} AS ${this.q(firstAlias)}`;
    const where: string[] = firstHop.sourceColumns.map(
      (col, i) =>
        `${qualifyColumn(this.sql, ownerAlias, col.name)} = ${qualifyColumn(this.sql, firstAlias, targetKeyColumn(firstHop.targetTable, col, i))}`
    );
    const firstTyped = typeCondition(
      this.sql,
      firstAlias,
      firstHop.targetMapping.typeColumn,
      firstHop.targetTable,
      firstHop.targetTypes,
      firstHop.targetUntyped
    );
    if (firstTyped) {
      where.push(firstTyped);
    }
    restHops.forEach((hop, idx) => {
      const prevAlias = aliases[idx];
      const nextAlias = aliases[idx + 1];
      const on = hop.sourceColumns.map(
        (col, i) =>
          `${qualifyColumn(this.sql, prevAlias, col.name)} = ${qualifyColumn(this.sql, nextAlias, targetKeyColumn(hop.targetTable, col, i))}`
      );
      const typed = typeCondition(
        this.sql,
        nextAlias,
        hop.targetMapping.typeColumn,
        hop.targetTable,
        hop.targetTypes,
        hop.targetUntyped
      );
      if (typed) {
        on.push(typed);
      }
      from += ` INNER JOIN ${this.q(hop.targetTable.name)} AS ${this.q(nextAlias)} ON (${on.join(" AND ")})`;
    });
    const lastAlias = aliases[aliases.length - 1];
    const leafMapping = hops[hops.length - 1].targetMapping;
    const invertIsNull =
      expression.operator === "IS NULL" && new Set(["column", "json", "extra", "reference"]).has(target.kind);
    const leafExpr = invertIsNull
      ? new WebdaQL.ComparisonExpression("IS NOT NULL", expression.attribute.join("."), null)
      : expression;
    const leafCondition = this.renderTargetComparison(
      lastAlias,
      leafMapping,
      leafPath,
      fullPath,
      target,
      leafExpr,
      nextDepth,
      undefined
    );
    where.push(`(${leafCondition.toString()})`);
    return new SQLConditionExpression(
      `${invertIsNull ? "NOT " : ""}EXISTS (SELECT 1 FROM ${from} WHERE ${where.join(" AND ")})`
    );
  }

  /**
   * Render a filter across a reverse `OneToMany` / `ModelsMapped` relation as a correlated `EXISTS` subquery
   * @param ownerAlias - alias of the owning table, undefined for the base table
   * @param ownerMapping - mapping of the owning table
   * @param localPath - path starting at the mapped attribute
   * @param fullPath - full attribute path from the root model, for error messages
   * @param resolved - the resolved `mapped` target
   * @param expression - the comparison expression
   * @param depth - current relation hop depth
   * @returns the correlated `EXISTS` expression
   * @throws WebdaError.BadRequest when queried without a sub-path, when depth exceeds {@link MAX_RELATION_DEPTH}, or
   *   when the target attribute does not exist
   */
  protected mappedComparison(
    ownerAlias: string | undefined,
    ownerMapping: TableMapping,
    localPath: string[],
    fullPath: string[],
    resolved: Extract<AttributeTarget, { kind: "mapped" }>,
    expression: WebdaQL.ComparisonExpression,
    depth: number
  ): WebdaQL.Expression {
    const rest = localPath.slice(1);
    if (!rest.length) {
      return this.rejectTarget(fullPath, resolved);
    }
    if (depth >= MAX_RELATION_DEPTH) {
      throw new WebdaError.BadRequest(
        `Relation path exceeds maximum depth of ${MAX_RELATION_DEPTH}: ${fullPath.join(".")}`
      );
    }
    const { source } = resolved;
    const nested = source.mapping.resolve(rest, depth + 1);
    if (nested.kind === "unknown") {
      throw new WebdaError.BadRequest(
        `Unknown attribute "${rest.join(".")}" on related model ${source.relation.target}`
      );
    }
    const outer = ownerAlias ?? this.table;
    const targetAlias = this.nextExistsAlias();
    let from = `${this.q(source.table.name)} AS ${this.q(targetAlias)}`;
    const where: string[] = [];
    if (source.link.kind === "columns") {
      source.link.columns.forEach((col, i) => {
        where.push(
          `${qualifyColumn(this.sql, targetAlias, col.name)} = ${qualifyColumn(this.sql, outer, targetKeyColumn(ownerMapping.table, col, i))}`
        );
      });
    } else {
      const jAlias = this.nextExistsAlias();
      const jTable = source.link.table;
      const joinOn = jTable.columns
        .filter(c => c.role === "owner")
        .map(
          (col, i) =>
            `${qualifyColumn(this.sql, jAlias, col.name)} = ${qualifyColumn(this.sql, targetAlias, targetKeyColumn(source.table, col, i))}`
        );
      from += ` INNER JOIN ${this.q(jTable.name)} AS ${this.q(jAlias)} ON (${joinOn.join(" AND ")})`;
      jTable.columns
        .filter(c => c.role === "target")
        .forEach((col, i) => {
          where.push(
            `${qualifyColumn(this.sql, jAlias, col.name)} = ${qualifyColumn(this.sql, outer, targetKeyColumn(ownerMapping.table, col, i))}`
          );
        });
    }
    const typed = typeCondition(
      this.sql,
      targetAlias,
      source.mapping.typeColumn,
      source.table,
      source.types,
      source.untyped
    );
    if (typed) {
      where.push(typed);
    }
    const leafCondition = this.renderTargetComparison(
      targetAlias,
      source.mapping,
      rest,
      fullPath,
      nested,
      expression,
      depth + 1,
      undefined
    );
    where.push(`(${leafCondition.toString()})`);
    return new SQLConditionExpression(`EXISTS (SELECT 1 FROM ${from} WHERE ${where.join(" AND ")})`);
  }

  /**
   * Return the comparison rendered for the column type, `IN` as `=` alternatives
   * @param column - a quoted (qualified) column
   * @param type - its type
   * @param expression - the comparison
   * @returns the comparison rendered for the column type, `IN` as `=` alternatives
   */
  protected columnComparison(
    column: string,
    type: ColumnType,
    expression: WebdaQL.ComparisonExpression
  ): WebdaQL.Expression {
    const compare = (operator: WebdaQL.ComparisonOperator, value: any) =>
      new SQLColumnComparisonExpression(operator, column, value, type, this.sql);
    if (expression.operator === "IN") {
      return new WebdaQL.OrExpression((<any[]>expression.value).map(v => compare("=", v)));
    }
    return compare(expression.operator, expression.value);
  }

  /**
   * Return the JSON comparison, `IN` as `=` alternatives
   * @param column - a JSON column
   * @param path - the path inside it
   * @param expression - the comparison
   * @param alias - optional table alias qualifying the JSON column
   * @returns the JSON comparison, `IN` as `=` alternatives
   */
  protected jsonComparison(
    column: string,
    path: string[],
    expression: WebdaQL.ComparisonExpression,
    alias?: string
  ): WebdaQL.Expression {
    const text = qualifyJsonText(this.sql, alias, column, path);
    const json = qualifyJsonValue(this.sql, alias, column, path);
    if (expression.operator === "IN") {
      return new WebdaQL.OrExpression(
        (<any[]>expression.value).map(v => new SQLComparisonExpression("=", text, v, this.dialect, json))
      );
    }
    return new SQLComparisonExpression(expression.operator, text, expression.value, this.dialect, json);
  }

  /**
   * A comparison on a link collection, as an `EXISTS` sub-query on its junction table:
   * - `tags CONTAINS 't1'`: the collection links to the key (a composite key is split);
   * - `contributors.role = 'editor'`: one item of the collection matches (a target key part, a link field or a path
   *   in the link attributes);
   * - on a map, the second segment is the key of the item: `reviewers.lead.since > 2020`, `reviewers.lead IS NULL`;
   * - `IS NULL` on the collection itself is `FALSE`: a link collection reads as an empty array or map, never null.
   * @param path - the attribute path relative to the owner table
   * @param target - the junction
   * @param expression - the comparison
   * @param ownerAlias - table alias of the junction owner
   * @param ownerTable - table plan of the junction owner
   * @param fullPath - full attribute path from the root model, for error messages
   * @returns the condition
   * @throws WebdaError.BadRequest for a comparison the junction cannot answer
   */
  protected junctionComparison(
    path: string[],
    target: Extract<AttributeTarget, { kind: "junction" }>,
    expression: WebdaQL.ComparisonExpression,
    ownerAlias: string = this.table,
    ownerTable: TablePlan = this.mapping.table,
    fullPath: string[] = path
  ): WebdaQL.Expression {
    const { table, relation } = target;
    const name = this.attributeName(fullPath);
    const unary = WebdaQL.UNARY_COMPARISON_OPERATORS.includes(expression.operator);
    const jAlias = this.nextExistsAlias();
    const conditions: string[] = [];
    let rest = path.slice(1);
    if (relation.kind === "linksMap" && rest.length) {
      conditions.push(`${qualifyColumn(this.sql, jAlias, KEY_COLUMN)} = ${sqlValue(rest[0])}`);
      rest = rest.slice(1);
      if (!rest.length) {
        if (!unary) {
          throw new WebdaError.BadRequest(`${name}: compare an attribute of the item or use IS [NOT] NULL`);
        }
        return this.junctionExists(
          table,
          conditions,
          expression.operator === "IS NULL",
          ownerAlias,
          ownerTable,
          jAlias
        );
      }
    }
    if (!rest.length) {
      if (unary) {
        if (ownerAlias !== this.table) {
          return new SQLConditionExpression(
            `${qualifyColumn(this.sql, ownerAlias, ownerTable.primaryKey[0])} ${expression.operator}`
          );
        }
        return new WebdaQL.BooleanExpression(expression.operator === "IS NOT NULL");
      }
      if (expression.operator !== "CONTAINS") {
        throw new WebdaError.BadRequest(
          `${name} is a link collection: use CONTAINS or compare an attribute of its items`
        );
      }
      conditions.push(this.targetKeyCondition(table, relation, expression.value, jAlias));
      return this.junctionExists(table, conditions, false, ownerAlias, ownerTable, jAlias);
    }
    if (relation.kind === "linksSimpleArray") {
      throw new WebdaError.BadRequest(`${name}: the items of ${relation.attribute} are keys, use CONTAINS`);
    }
    conditions.push(`(${this.itemComparison(table, rest, expression, name, jAlias).toString()})`);
    return this.junctionExists(table, conditions, false, ownerAlias, ownerTable, jAlias);
  }

  /**
   * Return the column qualified by its table
   * @param table - a junction table
   * @param column - one of its columns
   * @returns the column qualified by its table
   */
  protected junctionColumn(table: TablePlan, column: string): string {
    return `${this.q(table.name)}.${this.q(column)}`;
  }

  /**
   * Return the sub-query on the junction rows of the current row
   * @param table - a junction table
   * @param conditions - conditions on its rows
   * @param negate - `NOT EXISTS`
   * @param ownerAlias - alias of the owner table
   * @param ownerTable - table plan of the owner table
   * @param junctionAlias - optional alias for the junction table inside the subquery
   * @returns the sub-query on the junction rows of the current row
   */
  protected junctionExists(
    table: TablePlan,
    conditions: string[],
    negate: boolean,
    ownerAlias: string,
    ownerTable: TablePlan,
    junctionAlias: string
  ): WebdaQL.Expression {
    const jRef = `${this.q(table.name)} AS ${this.q(junctionAlias)}`;
    const owner = table.columns
      .filter(c => c.role === "owner")
      .map(
        (c, i) =>
          `${qualifyColumn(this.sql, junctionAlias, c.name)} = ${qualifyColumn(this.sql, ownerAlias, targetKeyColumn(ownerTable, c, i))}`
      );
    return new SQLConditionExpression(
      `${negate ? "NOT " : ""}EXISTS (SELECT 1 FROM ${jRef} WHERE ${[...owner, ...conditions].join(" AND ")})`
    );
  }

  /**
   * Return the condition on the target columns, `FALSE` when the key does not split into its parts
   * @param table - a junction table
   * @param relation - its relation
   * @param value - a target key, joined for a composite key
   * @param junctionAlias - alias for the junction table inside the subquery
   * @returns the condition on the target columns, `FALSE` when the key does not split into its parts
   */
  protected targetKeyCondition(
    table: TablePlan,
    relation: RelationPlan,
    value: unknown,
    junctionAlias: string
  ): string {
    const targets = table.columns.filter(c => c.role === "target");
    const key = String(value);
    const parts = targets.length === 1 ? [key] : decodePrimaryKey(key, targets.length, relation.keySeparator ?? "_");
    if (!parts) {
      return "FALSE";
    }
    return targets
      .map((c, i) => `${qualifyColumn(this.sql, junctionAlias, c.name)} = ${sqlValue(parts[i])}`)
      .join(" AND ");
  }

  /**
   * Return the comparison on a target key part, a link field or the link attributes
   * @param table - a junction table
   * @param path - the attribute path inside an item
   * @param expression - the comparison
   * @param name - the attribute, for messages
   * @param junctionAlias - alias for the junction table inside the subquery
   * @returns the comparison on a target key part, a link field or the link attributes
   * @throws WebdaError.BadRequest for a path the items do not have
   */
  protected itemComparison(
    table: TablePlan,
    path: string[],
    expression: WebdaQL.ComparisonExpression,
    name: string,
    junctionAlias: string
  ): WebdaQL.Expression {
    const [head, ...sub] = path;
    const column =
      table.columns.find(c => c.role === "target" && (c.keyPart ?? "uuid") === head) ??
      table.columns.find(c => c.role === "field" && c.field === head);
    if (column && column.type.kind !== "json") {
      if (sub.length) {
        throw new WebdaError.BadRequest(`${name}: ${head} is not a JSON attribute`);
      }
      return this.columnComparison(qualifyColumn(this.sql, junctionAlias, column.name), column.type, expression);
    }
    if (column) {
      return this.jsonComparison(column.name, sub, expression, junctionAlias);
    }
    const attributes = table.columns.find(c => c.role === "attributes");
    if (!attributes) {
      throw new WebdaError.BadRequest(`${name} is not an attribute of the items`);
    }
    return this.jsonComparison(attributes.name, path, expression, junctionAlias);
  }

  /**
   * A comparison on a reference to a composite key, on its key parts: the value is split on the key separator for
   * `=`, `!=` and `IN` (a value that does not split matches nothing, or everything for `!=`); `LIKE` and the
   * ordering operators compare the joined text; `IS NULL` holds when every part is NULL
   * @param path - the attribute path relative to the table
   * @param target - the reference
   * @param expression - the comparison
   * @param alias - optional table alias qualifying the reference columns
   * @param fullPath - full attribute path from the root model, for error messages
   * @returns the condition
   * @throws WebdaError.BadRequest for `CONTAINS` or a path inside the reference
   */
  protected referenceComparison(
    path: string[],
    target: Extract<AttributeTarget, { kind: "reference" }>,
    expression: WebdaQL.ComparisonExpression,
    alias?: string,
    fullPath: string[] = path
  ): WebdaQL.Expression {
    const { columns, relation } = target;
    const name = this.attributeName(fullPath);
    if (path.length > 1 || expression.operator === "CONTAINS") {
      throw new WebdaError.BadRequest(`${name} references a composite key: compare the whole key`);
    }
    const separator = relation.keySeparator!;
    const quoted = columns.map(c => (alias ? qualifyColumn(this.sql, alias, c.name) : this.q(c.name)));
    const parts = (value: unknown): string[] | undefined => decodePrimaryKey(String(value), columns.length, separator);
    const equals = (value: unknown): WebdaQL.Expression => {
      const values = parts(value);
      return values
        ? new WebdaQL.AndExpression(
            columns.map((c, i) => new SQLColumnComparisonExpression("=", quoted[i], values[i], c.type, this.sql))
          )
        : new WebdaQL.BooleanExpression(false);
    };
    switch (expression.operator) {
      case "IS NULL":
        return new SQLConditionExpression(`(${quoted.map(c => `${c} IS NULL`).join(" AND ")})`);
      case "IS NOT NULL":
        return new SQLConditionExpression(`(${quoted.map(c => `${c} IS NOT NULL`).join(" OR ")})`);
      case "=":
        return equals(expression.value);
      case "IN":
        return new WebdaQL.OrExpression((<unknown[]>expression.value).map(equals));
      case "!=": {
        const values = parts(expression.value);
        return values
          ? new WebdaQL.OrExpression(
              columns.map((c, i) => new SQLColumnComparisonExpression("!=", quoted[i], values[i], c.type, this.sql))
            )
          : new SQLConditionExpression(`(${quoted.map(c => `${c} IS NOT NULL`).join(" OR ")})`);
      }
    }
    const text = `(${quoted.map(c => this.sql.castText(c)).join(` || ${sqlString(separator)} || `)})`;
    if (expression.operator === "LIKE") {
      return new SQLConditionExpression(this.dialect.like(text, String(expression.value)));
    }
    return new SQLConditionExpression(
      typeof expression.value === "string" ? `${text} ${expression.operator} ${sqlValue(expression.value)}` : "FALSE"
    );
  }

  /**
   * Return the field the column holds
   * @param column - a column name of the table
   * @returns the field the column holds
   */
  protected fieldOf(column: string): string {
    return this.mapping.table.columns.find(c => c.name === column)!.field;
  }

  /**
   * Return the condition selecting the row when it belongs to this model: the row of another model sharing the table
   * is not found
   * @param primaryKey - a primary key, an object or the model instance
   * @param args - the statement parameters, extended with the key values
   * @returns the condition selecting the row
   */
  protected pkCondition(primaryKey: any, args: unknown[]): string {
    // A relational model always carries metadata
    return `${this.keyCondition(primaryKey, args)} AND ${this.getClassCondition(true)}`;
  }

  /**
   * Return the condition selecting the row of a key, whatever its model
   * @param primaryKey - a primary key, an object or the model instance
   * @param args - the statement parameters, extended with the key values
   * @returns the condition
   */
  protected keyCondition(primaryKey: any, args: unknown[]): string {
    const values: Record<string, unknown> = this.getPrimaryKey(primaryKey, true) as any;
    return this.mapping.primaryKey
      .map(column => {
        args.push(values[this.fieldOf(column)]);
        return `${this.q(column)} = ${this.dialect.placeholder(args.length)}`;
      })
      .join(" AND ");
  }

  /**
   * Return the quoted columns a read selects: every column of the table
   * @returns the quoted columns a read selects: every column of the table
   */
  protected selectList(): string {
    return this.mapping
      .readColumns()
      .map(c => this.qualifyBaseColumn(c))
      .join(", ");
  }

  /**
   * Return the owner key values of its junction rows, in owner column order
   * @param row - a row of the table
   * @param junction - a junction table
   * @returns the owner key values of its junction rows, in owner column order
   */
  protected ownerValues(row: Record<string, unknown>, junction: TablePlan): unknown[] {
    return junction.columns.filter(c => c.role === "owner").map(c => row[this.columnOfField(c.keyPart!)]);
  }

  /**
   * Return its column name
   * @param field - a field of the model
   * @returns its column name
   */
  protected columnOfField(field: string): string {
    return this.mapping.table.columns.find(c => c.field === field && c.role !== "extra")!.name;
  }

  /**
   * Read the junction rows of a page of rows: one statement per junction table
   * @param rows - the rows
   * @returns the junction rows by attribute, then by owner key
   */
  protected async loadJunctions(
    rows: Record<string, unknown>[]
  ): Promise<Map<string, Map<string, Record<string, unknown>[]>>> {
    const result = new Map<string, Map<string, Record<string, unknown>[]>>();
    if (!rows.length) {
      return result;
    }
    for (const { table, relation } of this.mapping.junctions()) {
      const owner = table.columns.filter(c => c.role === "owner");
      const args: unknown[] = [];
      const tuples = rows.map(
        row =>
          `(${this.ownerValues(row, table)
            .map(v => (args.push(v), this.dialect.placeholder(args.length)))
            .join(", ")})`
      );
      const keys = owner.length === 1 ? this.q(owner[0].name) : `(${owner.map(c => this.q(c.name)).join(", ")})`;
      const order = table.columns.find(c => c.role === "position" || c.role === "key")!.name;
      const res = await this.execute(
        `SELECT ${table.columns.map(c => this.q(c.name)).join(", ")} FROM ${this.q(table.name)} WHERE ${keys} IN (${tuples.join(", ")}) ORDER BY ${this.q(order)}`,
        args
      );
      const byOwner = new Map<string, Record<string, unknown>[]>();
      for (const junctionRow of res.rows) {
        const key = owner.map(c => String(junctionRow[c.name])).join("\u0000");
        byOwner.set(key, [...(byOwner.get(key) ?? []), junctionRow]);
      }
      result.set(relation.attribute, byOwner);
    }
    return result;
  }

  /**
   * Return the columns of the mapped rows (or of their junction rows) holding the owner key, and the owner columns
   * @param source - a filled `ModelsMapped`
   * @returns the columns of the mapped rows (or of their junction rows) holding the owner key, and the owner columns
   *   they match, in the same order
   */
  protected mappedKeys(source: MappedSource): { links: ColumnPlan[]; owner: string[] } {
    const links =
      source.link.kind === "columns" ? source.link.columns : source.link.table.columns.filter(c => c.role === "target");
    return {
      links,
      // A link to a planned model always names the key part it holds
      owner: links.map(c => this.columnOfField(c.keyPart!))
    };
  }

  /**
   * Read the items of a filled `ModelsMapped` for a page of rows: the rows of the mapped model linking to them,
   * through their reference columns or the junction of their link collection, in primary key order
   * @param rows - the rows
   * @param source - the mapped attribute
   * @returns the items (the mapped attributes and the `uuid` of the mapped row) by owner key
   */
  protected async loadMapped(
    rows: Record<string, unknown>[],
    source: MappedSource
  ): Promise<Map<string, Record<string, unknown>[]>> {
    const { table, mapping, link } = source;
    const { links, owner } = this.mappedKeys(source);
    const s = this.q("_s");
    const from = link.kind === "columns" ? s : this.q("_j");
    const linkColumns = links.map(c => `${from}.${this.q(c.name)}`);
    const args: unknown[] = [];
    const tuples = rows.map(
      row => `(${owner.map(c => (args.push(row[c]), this.dialect.placeholder(args.length))).join(", ")})`
    );
    const select = [
      ...table.columns.map(c => `${s}.${this.q(c.name)}`),
      ...linkColumns.map((c, i) => `${c} AS ${this.q(`_o${i}`)}`)
    ];
    let q = `SELECT ${select.join(", ")} FROM ${this.q(table.name)} ${s}`;
    if (link.kind === "junction") {
      const on = link.table.columns
        .filter(c => c.role === "owner")
        .map(
          c =>
            `${from}.${this.q(c.name)} = ${s}.${this.q(table.columns.find(k => k.field === c.keyPart && k.role !== "extra")!.name)}`
        );
      q += ` JOIN ${this.q(link.table.name)} ${from} ON ${on.join(" AND ")}`;
    }
    const type = `${s}.${this.q(mapping.typeColumn)}`;
    const typed = [
      `${type} IN (${source.types.map(t => sqlString(t)).join(", ")})`,
      ...(source.untyped ? [`${type} IS NULL`] : [])
    ];
    const keys = linkColumns.length === 1 ? linkColumns[0] : `(${linkColumns.join(", ")})`;
    q += ` WHERE ${keys} IN (${tuples.join(", ")}) AND (${typed.join(" OR ")})`;
    q += ` ORDER BY ${table.primaryKey.map(c => `${s}.${this.q(c)}`).join(", ")}`;
    const res = await this.execute(q, args);
    const decode = (v: unknown) => this.dialect.decode(v);
    const attributes = source.relation.attributes ?? ["uuid"];
    const byOwner = new Map<string, Record<string, unknown>[]>();
    const seen = new Set<string>();
    for (const row of res.rows) {
      const ownerKey = links.map((_, i) => String(row[`_o${i}`])).join("\u0000");
      const key =
        table.primaryKey.length === 1
          ? String(row[table.primaryKey[0]])
          : encodePrimaryKey(
              table.primaryKey.map(c => row[c]),
              table.primaryKeySeparator!
            );
      // A map linking twice to the same owner (two keys) is one mapped row
      if (seen.has(`${ownerKey}\u0000\u0000${key}`)) {
        continue;
      }
      seen.add(`${ownerKey}\u0000\u0000${key}`);
      const json = mapping.fromRow(row, new Map(), decode);
      const item: Record<string, unknown> = { uuid: key };
      for (const attribute of attributes) {
        if (json[attribute] !== undefined) {
          item[attribute] = json[attribute];
        }
      }
      byOwner.set(ownerKey, [...(byOwner.get(ownerKey) ?? []), item]);
    }
    return byOwner;
  }

  /**
   * Convert to instances
   * @param rows - rows of the table
   * @returns the model instances, their junction and filled `ModelsMapped` attributes set
   */
  protected async toInstances(rows: Record<string, unknown>[]): Promise<InstanceType<T>[]> {
    return (await this.toRecords(rows)).map(record => this.fromJSON(record));
  }

  /**
   * Convert rows to the data of their objects
   * @param rows - rows of the table
   * @returns what {@link fromJSON} loads, the junction and filled `ModelsMapped` attributes set
   */
  protected async toRecords(rows: Record<string, unknown>[]): Promise<any[]> {
    const junctions = await this.loadJunctions(rows);
    const mapped = new Map<string, Map<string, Record<string, unknown>[]>>();
    if (rows.length) {
      for (const [attribute, source] of this.mapping.mapped()) {
        mapped.set(attribute, await this.loadMapped(rows, source));
      }
    }
    const decode = (v: unknown) => this.dialect.decode(v);
    return rows.map(row => {
      const junctionRows = new Map<string, Record<string, unknown>[]>();
      for (const { table, relation } of this.mapping.junctions()) {
        const key = this.ownerValues(row, table)
          .map(v => String(v))
          .join("\u0000");
        junctionRows.set(relation.attribute, junctions.get(relation.attribute)?.get(key) ?? []);
      }
      const json = this.mapping.fromRow(row, junctionRows, decode);
      const type = (row[this.mapping.typeColumn] as string | null) ?? this.mapping.table.root;
      for (const [attribute, source] of this.mapping.mapped()) {
        if (type && !this.mapping.appliesTo(source.relation.model, type)) {
          continue;
        }
        const key = this.mappedKeys(source)
          .owner.map(c => String(row[c]))
          .join("\u0000");
        json[attribute] = mapped.get(attribute)!.get(key) ?? [];
      }
      return json;
    });
  }

  /**
   * Foreign key violations become Webda errors: a conflict when deleting a referenced row, a bad request otherwise;
   * a unique index collision is a conflict
   * @override
   */
  protected async execute(q: string, values?: any[]): Promise<{ rows: any[]; rowCount: number }> {
    try {
      return await super.execute(q, values);
    } catch (err) {
      throw this.mapError(q, err);
    }
  }

  /**
   * Map error
   * @param q - the statement that failed (or its kind: a deferred foreign key fails at `COMMIT`)
   * @param err - the error
   * @returns the Webda error of a foreign key violation or of a unique index collision (a primary key violation is
   *   left to the caller: it tells a duplicate row from a duplicate junction key), the error itself otherwise
   */
  mapError(q: string, err: unknown): unknown {
    const unique = this.sql.uniqueViolation(err);
    if (unique && !unique.primaryKey) {
      return new WebdaError.Conflict(`${this.modelIdentifier()}: ${this.describeUnique(unique)}`);
    }
    const violation = this.sql.isForeignKeyViolation(err);
    if (!violation) {
      return mapStatementError(this.sql, q, err);
    }
    const relation = this.relationOfConstraint(violation.constraint);
    const what = relation ? `${relation.model}.${relation.attribute}` : (violation.constraint ?? "a foreign key");
    return q.startsWith("DELETE")
      ? new WebdaError.Conflict(`Row still referenced through ${what}`)
      : new WebdaError.BadRequest(`Unknown reference for ${what}`);
  }

  /**
   * Return the fields it covers when the plan knows it, what the engine said otherwise
   * @param violation - a violated unique index, by name or by columns
   * @returns the fields it covers when the plan knows it, what the engine said otherwise
   */
  protected describeUnique(violation: UniqueViolation): string {
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((c, i) => c === b[i]);
    const index = this.mapping.plan.indexes.find(
      i =>
        i.name === violation.constraint ||
        (violation.columns !== undefined && i.table === violation.table && same(i.columns, violation.columns))
    );
    if (!index) {
      // What the engine reported: the constraint name (Postgres) or the columns (SQLite)
      const what = [violation.constraint, ...(violation.columns ?? [])].filter(Boolean).join(", ");
      return `unique constraint ${what} violated`;
    }
    return `${index.columns.map(c => this.fieldOf(c)).join(", ")} must be unique`;
  }

  /**
   * Return the relation it enforces, undefined for a junction key or an unknown constraint
   * @param constraint - a foreign key constraint name
   * @returns the relation it enforces, undefined for a junction key or an unknown constraint
   */
  protected relationOfConstraint(constraint: string | undefined): RelationPlan | undefined {
    // SQLite names no constraint: a relation without foreign key must not match an undefined name
    return constraint ? this.mapping.plan.relations.find(r => r.foreignKey === constraint) : undefined;
  }

  /** @override */
  async get(primaryKey: any): Promise<any> {
    const args: unknown[] = [];
    const condition = this.pkCondition(primaryKey, args);
    const res = await this.execute(`SELECT ${this.selectList()} FROM ${this.q(this.table)} WHERE ${condition}`, args);
    if (res.rowCount === 0) {
      throw new ModelNotFoundError(this.getPrimaryKey(primaryKey).toString());
    }
    return (await this.toInstances(res.rows))[0];
  }

  /**
   * Each key field has its own column
   * @override
   */
  protected readonly formerKeys: boolean = false;

  /** @override */
  async storedTypeAt(primaryKey: any): Promise<string | null | undefined> {
    const args: unknown[] = [];
    const condition = this.keyCondition(primaryKey, args);
    const res = await this.execute(
      `SELECT ${this.typeText()} AS type FROM ${this.q(this.table)} WHERE ${condition}`,
      args
    );
    return res.rowCount === 0 ? undefined : (res.rows[0].type ?? null);
  }

  /** @override */
  async getMany(primaryKeys: any[]): Promise<any[]> {
    // Two composite keys may have the same stored form: the fields are compared
    const identify = (key: any) => {
      const fields: any = this.getPrimaryKey(key, true);
      return JSON.stringify(this.pks.map(field => String(fields[field])));
    };
    const load = async (_: string[], group: any[]) => {
      const args: unknown[] = [];
      const conditions = group.map(key => `(${this.pkCondition(key, args)})`).join(" OR ");
      const { rows } = await this.execute(
        `SELECT ${this.selectList()} FROM ${this.q(this.table)} WHERE ${conditions}`,
        args
      );
      const records = await this.toRecords(rows);
      return new Map(records.map(record => [identify(record), record]));
    };
    return this.getByGroups(primaryKeys, load, record => this.fromJSON(record), { identify });
  }

  /** @override */
  async exists(primaryKey: any): Promise<boolean> {
    const args: unknown[] = [];
    const condition = this.pkCondition(primaryKey, args);
    const res = await this.execute(`SELECT 1 FROM ${this.q(this.table)} WHERE ${condition}`, args);
    return res.rowCount === 1;
  }

  /** @override */
  override buildCountSQL(filter: WebdaQL.Expression, max: number | undefined, args: any[]): string {
    return this.withQueryContext(true, ctx => {
      this.planQueryJoins(ctx.planner!, filter);
      ctx.qualifyBase = ctx.planner!.hasJoins;
      const where = this.getFilterCondition(filter, args);
      const from = `${this.tableRef()}${ctx.planner!.toSQL()}`;
      if (max === undefined) {
        return `SELECT COUNT(*) AS n FROM ${from} WHERE ${where}`;
      }
      if (!Number.isSafeInteger(max) || max <= 0) {
        throw new WebdaError.BadRequest(`Invalid count max: ${max}`);
      }
      return `SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${from} WHERE ${where} LIMIT ${max + 1}) s`;
    });
  }

  /** @override */
  async query(queryStr: string | any): Promise<{ results: InstanceType<T>[]; continuationToken?: string }> {
    // A query object built or changed by code goes back through the grammar before any SQL is written
    const parsed = typeof queryStr === "string" ? WebdaQL.parse(queryStr) : WebdaQL.normalizeQuery(queryStr);
    WebdaQL.assertFilterQuery(parsed);
    const args: any[] = [];
    const built = this.withQueryContext(true, ctx => {
      this.planQueryJoins(ctx.planner!, parsed.filter, parsed.orderBy);
      ctx.qualifyBase = ctx.planner!.hasJoins;
      let sql = this.getFilterCondition(parsed.filter, args);
      const order = (parsed.orderBy ?? []).flatMap(c => this.orderKeys(this.sortKeys(c.field), c.direction));
      const keys = this.keyColumns();
      const start = this.startOfPage(
        (parsed as any).continuationToken,
        order.length > 0,
        this.mapping.primaryKey.map((name, i) => ({
          column: keys[i],
          text: ["text", "varchar"].includes(this.mapping.table.columns.find(c => c.name === name)!.type.kind)
        }))
      );
      const { offset, after } = start;
      if (after) {
        sql += ` AND ${this.afterKey(after, args)}`;
      }
      // The key last: a page counts the rows before it, their order must be the same each time
      sql += ` ORDER BY ${[...order, ...start.keys].join(", ")}`;
      if (parsed.limit === 0) {
        return undefined;
      }
      const limit = parsed.limit ?? 1000;
      sql += ` LIMIT ${limit}`;
      if (offset) {
        sql += ` OFFSET ${offset}`;
      }
      // The keys as the engine compares them: the driver can round a date or a number
      const exact = keys.map((key, i) => `${this.sql.exactValue?.(key) ?? key} AS ${this.q(`__key${i}`)}`);
      const statement = `SELECT ${[this.selectList(), ...(order.length ? [] : exact)].join(", ")} FROM ${this.q(this.table)}${ctx.planner!.toSQL()} WHERE ${sql}`;
      return { statement, limit, order, start, keys };
    });
    if (!built) {
      return { results: [] };
    }
    const res = await this.executeRead(built.statement, args);
    const results = await this.toInstances(res.rows);
    const last = res.rows[res.rows.length - 1];
    return {
      results,
      continuationToken:
        built.limit > results.length
          ? undefined
          : built.order.length
            ? built.start.next(built.limit)
            : keyToken(built.keys.map((_, i) => last[`__key${i}`]))
    };
  }

  /**
   * Check whether numeric
   * @param column - a column
   * @returns whether it holds a number
   */
  protected isNumeric(column: ColumnPlan): boolean {
    return ["bigint", "double", "decimal"].includes(column.type.kind);
  }
  /**
   * Run a statement on a transaction client or on the store client, with the same error mapping
   * @param tx - the transaction client, undefined for the store client
   * @param q - the statement
   * @param values - its parameters
   * @returns the result
   */
  protected async run(
    tx: SQLClient | undefined,
    q: string,
    values?: unknown[]
  ): Promise<{ rows: any[]; rowCount: number }> {
    if (!tx) {
      return this.execute(q, values);
    }
    try {
      return await tx.query(q, values as any[]);
    } catch (err) {
      throw this.mapError(q, err);
    }
  }

  /**
   * Run statements in one transaction when they are several, directly otherwise. Deferred foreign keys fail at
   * COMMIT: that error is mapped like the statement's
   * @param needed - whether several statements are involved
   * @param kind - the statement kind, for the error mapping
   * @param fn - the statements
   * @returns the function result
   */
  protected async maybeTransact<R>(
    needed: boolean,
    kind: "INSERT" | "UPDATE" | "DELETE",
    fn: (tx: SQLClient | undefined) => Promise<R>
  ): Promise<R> {
    if (!needed) {
      return fn(undefined);
    }
    try {
      return await this.transact(tx => fn(tx));
    } catch (err) {
      throw this.mapError(kind, err);
    }
  }

  /**
   * Convert to JSON record
   * @param item - an object or plain data
   * @param fallbackType - the type stamped when the object declares none
   * @returns its serialized JSON, `__type` set when known
   */
  protected toJSONRecord(item: any, fallbackType?: string): Record<string, unknown> {
    return JSON.parse(this.toStoredJSON(item, fallbackType));
  }

  /**
   * Return the identifier of the repository model
   * @returns the identifier of the repository model
   */
  protected modelIdentifier(): string {
    return (this.model as any).Metadata.Identifier;
  }

  /**
   * Replace (or create) the junction rows of one owner
   * @param tx - the transaction client
   * @param owner - the owner object (its primary key fields)
   * @param junction - the rows
   * @param replace - delete the current rows first
   */
  protected async writeJunction(
    tx: SQLClient | undefined,
    owner: Record<string, unknown>,
    junction: JunctionWrite,
    replace: boolean
  ): Promise<void> {
    const table = junction.table;
    if (replace) {
      const args: unknown[] = [];
      await this.run(tx, `DELETE FROM ${this.q(table.name)} WHERE ${this.ownerCondition(table, owner, args)}`, args);
    }
    if (!junction.rows.length) {
      return;
    }
    // A links array mixing keys and objects: the rows do not share their columns
    const columns = [...new Set(junction.rows.flatMap(row => Object.keys(row)))];
    const args: unknown[] = [];
    const tuples = junction.rows.map(
      row => `(${columns.map(c => (args.push(row[c] ?? null), this.dialect.placeholder(args.length))).join(", ")})`
    );
    await this.run(
      tx,
      `INSERT INTO ${this.q(table.name)} (${columns.map(c => this.q(c)).join(", ")}) VALUES ${tuples.join(", ")}`,
      args
    );
  }

  /**
   * Write the junction rows of an object: a key listed twice in a link collection is a bad request
   * @param tx - the transaction client
   * @param owner - the owner object (its primary key fields)
   * @param junctions - the rows by junction
   * @param replace - delete the current rows first
   */
  protected async writeJunctions(
    tx: SQLClient | undefined,
    owner: Record<string, unknown>,
    junctions: JunctionWrite[],
    replace: boolean
  ): Promise<void> {
    for (const junction of junctions) {
      try {
        await this.writeJunction(tx, owner, junction, replace);
      } catch (err) {
        throw this.sql.uniqueViolation(err)?.primaryKey
          ? new WebdaError.BadRequest(`${this.attributeName([junction.relation.attribute])} holds a key twice`)
          : err;
      }
    }
  }

  /**
   * Return the condition selecting the junction rows of the owner
   * @param table - a junction table
   * @param owner - the owner object (its primary key fields)
   * @param args - the statement parameters, extended
   * @returns the condition selecting the junction rows of the owner
   */
  protected ownerCondition(table: TablePlan, owner: Record<string, unknown>, args: unknown[]): string {
    return Object.entries(this.mapping.ownerColumns(table, owner))
      .map(([column, value]) => {
        args.push(value);
        return `${this.q(column)} = ${this.dialect.placeholder(args.length)}`;
      })
      .join(" AND ");
  }

  /**
   * The SET assignments of a row write: the extra column merged, the type kept when the data declares none
   * @param row - the row
   * @param args - the statement parameters, extended
   * @returns the assignments
   */
  protected assignments(row: Pick<RowWrite, "columns" | "values">, args: unknown[]): string[] {
    const sets: string[] = [];
    let typed = false;
    row.columns.forEach((column, i) => {
      const value = row.values[i];
      if (column === this.mapping.extraColumn) {
        // toRow serialized the extra object for an INSERT; the UPDATE merges it
        sets.push(`${this.q(column)} = ${this.sql.columnJsonMerge(column, JSON.parse(value as string), args)}`);
      } else if (column === this.mapping.typeColumn) {
        // Plain data keeps the stored type: a write through a parent repository never re-types a subclass row. A row
        // without type stays without: nothing tells which model of the table it is
        if (value !== null && value !== undefined) {
          typed = true;
          args.push(value);
          sets.push(
            `${this.q(column)} = CASE WHEN COALESCE(${this.q(column)}, '') = '' THEN ${this.q(column)} ELSE ${this.dialect.placeholder(args.length)} END`
          );
        }
      } else {
        args.push(value);
        sets.push(`${this.q(column)} = ${this.dialect.placeholder(args.length)}`);
      }
    });
    if (!typed) {
      // Also the assignment of a write without any field
      sets.push(`${this.typeText()} = ${this.typeText()}`);
    }
    return sets;
  }

  /**
   * Write a row and its junctions: the UPDATE must hit one row, the junctions are replaced in the same transaction
   * @param primaryKey - the row key
   * @param row - the row
   * @param conditionField - write condition field
   * @param condition - write condition value
   * @param within - the client of the transaction this write is part of, if any
   */
  protected async writeRow(
    primaryKey: any,
    row: RowWrite,
    conditionField?: any,
    condition?: any,
    within?: SQLClient
  ): Promise<void> {
    const key = this.getPrimaryKey(primaryKey).toString();
    const owner = this.getPrimaryKey(primaryKey, true) as Record<string, unknown>;
    const transact = within
      ? (fn: (tx: SQLClient | undefined) => Promise<void>) => fn(within)
      : (fn: (tx: SQLClient | undefined) => Promise<void>) =>
          this.maybeTransact(row.junctions.length > 0, "UPDATE", fn);
    await transact(async tx => {
      const args: unknown[] = [];
      const sets = this.assignments(row, args);
      let q = `UPDATE ${this.q(this.table)} SET ${sets.join(", ")} WHERE ${this.pkCondition(primaryKey, args)}`;
      if (conditionField) {
        q += this.getQueryCondition(condition, conditionField as string, args);
      }
      const res = await this.run(tx, q, args);
      if (res.rowCount === 0) {
        throw conditionField
          ? new UpdateConditionFailError(key as any, conditionField as string, condition)
          : new StoreNotFoundError(key as any, this.table);
      }
      await this.writeJunctions(tx, owner, row.junctions, true);
    });
  }

  /** @override */
  async create(data: any, _save: boolean = true): Promise<any> {
    const item = this.buildItem(data);
    const key = this.getPrimaryKey(item).toString();
    const json = this.toJSONRecord(item, this.modelIdentifier());
    const row = this.mapping.toRow(json, this.modelIdentifier(), false);
    const placeholders = row.values.map((_, i) => this.dialect.placeholder(i + 1));
    await this.maybeTransact(
      row.junctions.some(j => j.rows.length > 0),
      "INSERT",
      async tx => {
        try {
          await this.run(
            tx,
            `INSERT INTO ${this.q(this.table)} (${row.columns.map(c => this.q(c)).join(", ")}) VALUES (${placeholders.join(", ")})`,
            row.values
          );
        } catch (err) {
          // Primary key violation: the object exists, never overwrite it (a unique index collision is already mapped)
          if (this.sql.uniqueViolation(err)?.primaryKey) {
            throw new AlreadyExistsError(key);
          }
          throw err;
        }
        await this.writeJunctions(tx, json, row.junctions, false);
      }
    );
    return item;
  }

  /** @override */
  async update(data: any, conditionField?: any, condition?: any): Promise<void> {
    const json = this.toJSONRecord(data);
    await this.writeRow(data, this.mapping.toRow(json, this.modelIdentifier(), false), conditionField, condition);
  }

  /** @override */
  async patch(primaryKey: any, data: any, conditionField?: any, condition?: any): Promise<void> {
    if (!hasPaths(data ?? {})) {
      return this.patchAttributes(undefined, primaryKey, data ?? {}, conditionField, condition);
    }
    // A column holds a whole attribute: a path is written with the rest of its attribute, read once the row is locked
    // so that no other write of the attribute comes between the read and the write
    const key = this.getPrimaryKey(primaryKey).toString();
    await this.transact(async tx => {
      await this.lockRow(tx, primaryKey, key, conditionField, condition);
      const args: unknown[] = [];
      const where = this.pkCondition(primaryKey, args);
      const res = await this.run(tx, `SELECT ${this.selectList()} FROM ${this.q(this.table)} WHERE ${where}`, args);
      const [stored] = await this.toInstances(res.rows);
      await this.patchAttributes(tx, primaryKey, foldPaths(data, stored), conditionField, condition);
    }).catch(err => {
      throw this.mapError("UPDATE", err);
    });
  }

  /**
   * Write the attributes of a patch
   * @param tx - the transaction client, undefined to write on the store client
   * @param primaryKey - the row key
   * @param data - the patch, without any path
   * @param conditionField - write condition field
   * @param condition - write condition value
   */
  protected async patchAttributes(
    tx: SQLClient | undefined,
    primaryKey: any,
    data: any,
    conditionField?: any,
    condition?: any
  ): Promise<void> {
    const { attributes, removed } = readPatch(data);
    // The same JSON round trip as create and update: relation instances serialize through their toJSON, the undefined
    // values of an object of a class are not patched
    const json: Record<string, unknown> = this.toStoredData(attributes);
    for (const name of removed) json[name] = null;
    // An enumerable `__type` of plain data is never trusted
    delete json.__type;
    const keyValues = this.getPrimaryKey(primaryKey, true) as Record<string, unknown>;
    const row = this.mapping.toRow({ ...keyValues, ...json }, this.modelIdentifier(), true);
    // The key columns are never patched
    const kept = row.columns
      .map((column, i) => [column, row.values[i]] as const)
      .filter(([column]) => !this.mapping.primaryKey.includes(column));
    await this.writeRow(
      primaryKey,
      { columns: kept.map(([c]) => c), values: kept.map(([, v]) => v), junctions: row.junctions },
      conditionField,
      condition,
      tx
    );
  }

  /** @override */
  async delete(primaryKey: any, conditionField?: any, condition?: any): Promise<void> {
    const key = this.getPrimaryKey(primaryKey).toString();
    const owner = this.getPrimaryKey(primaryKey, true) as Record<string, unknown>;
    const junctions = this.mapping.junctions();
    await this.maybeTransact(junctions.length > 0, "DELETE", async tx => {
      const args: unknown[] = [];
      let q = `DELETE FROM ${this.q(this.table)} WHERE ${this.pkCondition(primaryKey, args)}`;
      if (conditionField) {
        q += this.getQueryCondition(condition, conditionField as string, args);
      }
      const res = await this.run(tx, q, args);
      if (res.rowCount === 0) {
        if (conditionField) {
          throw new UpdateConditionFailError(key as any, conditionField as string, condition);
        }
        // No row of this model: the junction rows of the key are not its own
        return;
      }
      for (const { table } of junctions) {
        const junctionArgs: unknown[] = [];
        await this.run(
          tx,
          `DELETE FROM ${this.q(table.name)} WHERE ${this.ownerCondition(table, owner, junctionArgs)}`,
          junctionArgs
        );
      }
    });
  }

  /** @override */
  async removeAttribute(primaryKey: any, attribute: any, conditionField?: any, condition?: any): Promise<void> {
    const key = this.getPrimaryKey(primaryKey).toString();
    const name = String(attribute);
    const target = this.mapping.resolve(this.checkPath([name]));
    const args: unknown[] = [];
    let set: string;
    if (target.kind === "column" || target.kind === "json") {
      set = `${this.q(target.column.name)} = NULL`;
    } else if (target.kind === "reference") {
      set = target.columns.map(c => `${this.q(c.name)} = NULL`).join(", ");
    } else if (target.kind === "extra") {
      args.push(name);
      set = `${this.q(target.column.name)} = ${this.sql.columnJsonRemoveKey(target.column.name, args.length)}`;
    } else if (target.kind === "junction") {
      const owner = this.getPrimaryKey(primaryKey, true) as Record<string, unknown>;
      await this.transact(async tx => {
        await this.lockRow(tx, primaryKey, key, conditionField, condition);
        await this.writeJunction(tx, owner, { table: target.table, relation: target.relation, rows: [] }, true);
      }).catch(err => {
        throw this.mapError("DELETE", err);
      });
      return;
    } else {
      throw new WebdaError.BadRequest(`${this.attributeName([name])} cannot be removed`);
    }
    let q = `UPDATE ${this.q(this.table)} SET ${set} WHERE ${this.pkCondition(primaryKey, args)}`;
    if (conditionField) {
      q += this.getQueryCondition(condition, conditionField as string, args);
    }
    const res = await this.execute(q, args);
    if (res.rowCount === 0) {
      throw conditionField
        ? new UpdateConditionFailError(key as any, conditionField as string, condition)
        : new StoreNotFoundError(key as any, this.table);
    }
  }

  /**
   * Return the assignment of the `@updatedAt` attribute of the model, when it tags one and it is a column
   * @param args - the statement parameters, extended
   * @returns the assignment, empty otherwise
   */
  protected lastUpdateSet(args: unknown[]): string[] {
    const attribute = this.updatedAtAttribute();
    const target = attribute ? this.mapping.resolve([attribute]) : undefined;
    if (target?.kind !== "column") {
      return [];
    }
    args.push(new Date().toISOString());
    return [`${this.q(target.column.name)} = ${this.dialect.placeholder(args.length)}`];
  }

  /**
   * One UPDATE of the JSON column holding the attribute
   * @override
   */
  async compareAndSet(
    primaryKey: any,
    path: (string | number)[],
    expected: string,
    value: string
  ): Promise<boolean | undefined> {
    const segments = path.map(String);
    if (segments.some(segment => !/^[A-Za-z0-9_]+$/.test(segment))) {
      return undefined;
    }
    const target = this.mapping.resolve(segments);
    if ((target.kind !== "json" && target.kind !== "extra") || !target.path.length) {
      return undefined;
    }
    const column = target.column.name;
    const args: unknown[] = [JSON.stringify(value)];
    let q = `UPDATE ${this.q(this.table)} SET ${this.q(column)} = ${this.sql.columnJsonSetPath(column, target.path, 1)} WHERE ${this.pkCondition(primaryKey, args)}`;
    args.push(expected);
    q += ` AND ${this.sql.columnJsonText(column, target.path)}=${this.dialect.placeholder(args.length)}`;
    return (await this.execute(q, args)).rowCount === 1;
  }

  /** @override */
  async incrementAttributes(primaryKey: any, info: any, conditionField?: any, condition?: any): Promise<void> {
    const key = this.getPrimaryKey(primaryKey).toString();
    const entries: { property: string; value: number }[] = Array.isArray(info)
      ? info.map((e: any) =>
          typeof e === "string" ? { property: e, value: 1 } : { property: e.property, value: e.value ?? 1 }
        )
      : Object.entries(info).map(([property, value]) => ({ property: String(property), value: value as number }));
    const args: unknown[] = [];
    const sets = entries.map(({ property, value }) => {
      const target = this.mapping.resolve(this.checkPath([property]));
      if (target.kind !== "column" || !this.isNumeric(target.column)) {
        throw new NotANumberError(property);
      }
      args.push(value);
      const column = this.q(target.column.name);
      return `${column} = COALESCE(${column}, 0) + ${this.dialect.placeholder(args.length)}`;
    });
    sets.push(...this.lastUpdateSet(args));
    let q = `UPDATE ${this.q(this.table)} SET ${sets.join(", ")} WHERE ${this.pkCondition(primaryKey, args)}`;
    if (conditionField) {
      q += this.getQueryCondition(condition, conditionField as string, args);
    }
    const res = await this.execute(q, args);
    if (res.rowCount === 0) {
      throw conditionField
        ? new UpdateConditionFailError(key as any, conditionField as string, condition)
        : new StoreNotFoundError(key as any, this.table);
    }
  }

  /**
   * Return its JSON column, or its junction when it is a simple link array
   * @param collection - a collection attribute
   * @returns its JSON column, or its junction when it is a simple link array
   * @throws WebdaError.BadRequest for any other attribute
   */
  protected collectionTarget(
    collection: any
  ): Extract<AttributeTarget, { kind: "json" | "junction" }> | Extract<AttributeTarget, { kind: "extra" }> {
    const name = String(collection);
    const target = this.mapping.resolve(this.checkPath([name]));
    if (target.kind === "json" || target.kind === "extra") {
      return target;
    }
    if (target.kind === "junction" && target.relation.kind === "linksSimpleArray") {
      return target;
    }
    throw new WebdaError.BadRequest(`${this.attributeName([name])} is not a collection`);
  }

  /**
   * Return the number of junction rows of the owner
   * @param tx - the transaction client
   * @param table - a junction table
   * @param owner - the owner object (its primary key fields)
   * @returns the number of junction rows of the owner
   */
  protected async junctionCount(tx: SQLClient, table: TablePlan, owner: Record<string, unknown>): Promise<number> {
    const args: unknown[] = [];
    const res = await this.run(
      tx,
      `SELECT count(*) AS n FROM ${this.q(table.name)} WHERE ${this.ownerCondition(table, owner, args)}`,
      args
    );
    return Number(res.rows[0].n);
  }

  /**
   * Lock the owner row for the transaction, so a concurrent write of its junctions waits and its condition still
   * holds at COMMIT. An UPDATE changing nothing: every engine has it, unlike `SELECT ... FOR UPDATE`
   * @param tx - the transaction client
   * @param primaryKey - the owner key
   * @param key - the key text
   * @param conditionField - write condition field
   * @param condition - write condition value
   */
  protected async lockRow(
    tx: SQLClient,
    primaryKey: any,
    key: string,
    conditionField?: any,
    condition?: any
  ): Promise<void> {
    const args: unknown[] = [];
    const column = this.q(this.mapping.primaryKey[0]);
    let q = `UPDATE ${this.q(this.table)} SET ${column} = ${column} WHERE ${this.pkCondition(primaryKey, args)}`;
    if (conditionField) {
      q += this.getQueryCondition(condition, conditionField as string, args);
    }
    const res = await this.run(tx, q, args);
    if (res.rowCount === 0) {
      throw conditionField
        ? new UpdateConditionFailError(key as any, conditionField as string, condition)
        : new StoreNotFoundError(key as any, this.table);
    }
  }

  /** @override */
  async upsertItemToCollection(
    primaryKey: any,
    collection: any,
    item: any,
    index?: number,
    itemWriteConditionField?: any,
    itemWriteCondition?: any
  ): Promise<void> {
    const key = this.getPrimaryKey(primaryKey).toString();
    const target = this.collectionTarget(collection);
    const owner = this.getPrimaryKey(primaryKey, true) as Record<string, unknown>;
    const conditional = this.hasItemCondition(itemWriteConditionField, itemWriteCondition);
    if (target.kind === "junction") {
      const table = target.table;
      const targetColumn = table.columns.find(c => c.role === "target")!.name;
      const position = table.columns.find(c => c.role === "position")!.name;
      const targetKey = typeof item === "object" && item !== null ? item.uuid : item;
      await this.transact(async tx => {
        await this.lockRow(tx, primaryKey, key);
        if (index !== undefined) {
          const args: unknown[] = [targetKey, index];
          const p = (i: number) => this.dialect.placeholder(i);
          let q = `UPDATE ${this.q(table.name)} SET ${this.q(targetColumn)} = ${p(1)} WHERE ${this.q(position)} = ${p(2)} AND ${this.ownerCondition(table, owner, args)}`;
          if (conditional) {
            args.push(itemWriteCondition);
            q += ` AND ${this.q(targetColumn)} = ${this.dialect.placeholder(args.length)}`;
          }
          const res = await this.run(tx, q, args);
          if (res.rowCount > 0) {
            return;
          }
          if (conditional) {
            throw new UpdateConditionFailError(key as any, String(itemWriteConditionField), itemWriteCondition);
          }
        } else if (conditional) {
          // An append with a write condition never matches, like the other stores
          throw new UpdateConditionFailError(key as any, String(itemWriteConditionField), itemWriteCondition);
        }
        // Append (an index beyond the end appends too)
        const count = await this.junctionCount(tx, table, owner);
        const row = { ...this.mapping.ownerColumns(table, owner), [targetColumn]: targetKey, [position]: count };
        await this.writeJunction(tx, owner, { table, relation: target.relation, rows: [row] }, false);
      }).catch(err => {
        if (this.dialect.isUniqueViolation(err)) {
          throw new WebdaError.Conflict(`${this.attributeName([String(collection)])} already holds ${targetKey}`);
        }
        throw this.mapError("INSERT", err);
      });
      return;
    }
    const column = target.column.name;
    // The item is bound as a parameter: inlining it would break (and inject) on any quote
    const args: unknown[] = [withStoredForm(() => JSON.stringify(item))];
    const sets = [`${this.q(column)} = ${this.sql.columnJsonSetItem(column, 1, index)}`, ...this.lastUpdateSet(args)];
    let q = `UPDATE ${this.q(this.table)} SET ${sets.join(", ")} WHERE ${this.pkCondition(primaryKey, args)}`;
    q += this.getItemCondition(key, index, itemWriteConditionField, itemWriteCondition, args, {
      equals: (field, param) => this.sql.columnJsonItemCondition(column, index!, field, param),
      text: path => this.sql.columnJsonText(column, [String(index), ...path])
    });
    const res = await this.execute(q, args);
    if (res.rowCount === 0) {
      throw conditional
        ? new UpdateConditionFailError(key as any, String(itemWriteConditionField), itemWriteCondition)
        : new StoreNotFoundError(key as any, this.table);
    }
  }

  /** @override */
  async deleteItemFromCollection(
    primaryKey: any,
    collection: any,
    index: number,
    itemWriteConditionField?: any,
    itemWriteCondition?: any
  ): Promise<void> {
    const key = this.getPrimaryKey(primaryKey).toString();
    const target = this.collectionTarget(collection);
    const owner = this.getPrimaryKey(primaryKey, true) as Record<string, unknown>;
    const conditional = this.hasItemCondition(itemWriteConditionField, itemWriteCondition);
    if (target.kind === "junction") {
      const table = target.table;
      const targetColumn = table.columns.find(c => c.role === "target")!.name;
      const position = this.q(table.columns.find(c => c.role === "position")!.name);
      await this.transact(async tx => {
        await this.lockRow(tx, primaryKey, key);
        const args: unknown[] = [index];
        let q = `DELETE FROM ${this.q(table.name)} WHERE ${position} = ${this.dialect.placeholder(1)} AND ${this.ownerCondition(table, owner, args)}`;
        if (conditional) {
          args.push(itemWriteCondition);
          q += ` AND ${this.q(targetColumn)} = ${this.dialect.placeholder(args.length)}`;
        }
        const res = await this.run(tx, q, args);
        if (res.rowCount === 0) {
          throw conditional
            ? new UpdateConditionFailError(key as any, String(itemWriteConditionField), itemWriteCondition)
            : new StoreNotFoundError(key as any, this.table);
        }
        const renumber: unknown[] = [index];
        await this.run(
          tx,
          `UPDATE ${this.q(table.name)} SET ${position} = ${position} - 1 WHERE ${position} > ${this.dialect.placeholder(1)} AND ${this.ownerCondition(table, owner, renumber)}`,
          renumber
        );
      });
      return;
    }
    const column = target.column.name;
    const args: unknown[] = [];
    const sets = [`${this.q(column)} = ${this.sql.columnJsonRemoveItem(column, index)}`, ...this.lastUpdateSet(args)];
    let q = `UPDATE ${this.q(this.table)} SET ${sets.join(", ")} WHERE ${this.pkCondition(primaryKey, args)}`;
    q += this.getItemCondition(key, index, itemWriteConditionField, itemWriteCondition, args, {
      equals: (field, param) => this.sql.columnJsonItemCondition(column, index!, field, param),
      text: path => this.sql.columnJsonText(column, [String(index), ...path])
    });
    const res = await this.execute(q, args);
    if (res.rowCount === 0) {
      throw conditional
        ? new UpdateConditionFailError(key as any, String(itemWriteConditionField), itemWriteCondition)
        : new StoreNotFoundError(key as any, this.table);
    }
  }

  /**
   * Update in bulk: a column assignment binds the encoded value, a path into a JSON column (or an unknown field into
   * the extra column) is set in place; one assignment per JSON column
   * @override
   */
  async updateMany(statement: string | WebdaQL.Query, params?: WebdaQL.QueryParameters): Promise<number> {
    const parsed = await this.parseStatement("UPDATE", statement, params);
    const args: unknown[] = [];
    const sets: string[] = [];
    const jsonColumns = new Set<string>();
    for (const { field, value } of parsed.assignments!) {
      const path = this.checkPath(field.split("."));
      const target = this.mapping.resolve(path);
      if (target.kind === "column") {
        if (path.length > 1) {
          throw new WebdaError.BadRequest(`${this.attributeName(path)}: ${target.column.name} is not a JSON column`);
        }
        args.push(this.mapping.encode(value, target.column));
        sets.push(`${this.q(target.column.name)} = ${this.dialect.placeholder(args.length)}`);
      } else if (target.kind === "json" || target.kind === "extra") {
        const column = target.column.name;
        if (jsonColumns.has(column)) {
          throw new WebdaError.BadRequest(`${this.attributeName(path)}: one assignment per JSON column (${column})`);
        }
        jsonColumns.add(column);
        if (!target.path.length) {
          args.push(JSON.stringify(value));
          sets.push(`${this.q(column)} = ${this.dialect.placeholder(args.length)}`);
        } else {
          args.push(JSON.stringify(value));
          sets.push(`${this.q(column)} = ${this.sql.columnJsonSetPath(column, target.path, args.length)}`);
        }
      } else {
        this.target(path);
      }
    }
    const res = await this.execute(
      `UPDATE ${this.q(this.table)} SET ${sets.join(", ")} WHERE ${this.getStatementCondition(parsed, args)}`,
      args
    );
    return res.rowCount;
  }

  /**
   * Delete every row of the table and of its junctions (tests), in one transaction so the deferred foreign keys of a
   * self reference are checked once every row is gone
   * @override
   */
  async __clean(): Promise<void> {
    await this.transact(async tx => {
      for (const { table } of this.mapping.junctions()) {
        await this.run(tx, `DELETE FROM ${this.q(table.name)}`, []);
      }
      await this.run(tx, `DELETE FROM ${this.q(this.table)}`, []);
    });
  }
}
