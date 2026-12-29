import type { JSONType, SQLDialect, UpdatedAt } from "@webda/sql";
import { readPatch, sqlString, sqlValue } from "@webda/sql";
import * as WebdaQL from "@webda/ql";
import { LIKE_FUNCTION } from "./connection.js";

const KEY = /^[A-Za-z0-9_]+$/;

/**
 * JSON1 path of validated segments: numeric segments index arrays
 * @param path - the segments
 * @returns the path, e.g. `$.list[1].v`
 */
export function jsonPath(path: string[]): string {
  return (
    "$" +
    path
      .map(segment => {
        if (/^\d+$/.test(segment)) {
          return `[${segment}]`;
        }
        if (!KEY.test(segment)) {
          throw new Error(`Invalid attribute: ${segment}`);
        }
        return `.${segment}`;
      })
      .join("")
  );
}

/**
 * GLOB pattern of a LIKE pattern: `%` → `*`, `_` → `?`, GLOB metacharacters escaped. The pattern is read by
 * `WebdaQL.parseLikePattern`, as the in-memory matcher reads it.
 *
 * SQLite LIKE is case-insensitive for ASCII; GLOB is case-sensitive like the in-memory and PostgreSQL semantics.
 * @param like - the LIKE pattern
 * @returns the GLOB pattern
 */
export function globPattern(like: string): string {
  return WebdaQL.renderLikePattern(like, {
    any: "*",
    one: "?",
    literal: char => (char === "*" || char === "?" || char === "[" ? `[${char}]` : char)
  });
}

/**
 * Whether GLOB matches a LIKE pattern in one comparison: a text, or a prefix followed by `%`
 * @param like - the LIKE pattern
 * @returns false when the pattern holds a `_`, or anything after a `%`
 */
function isPrefixPattern(like: string): boolean {
  const tokens = WebdaQL.parseLikePattern(like);
  return tokens.every((token, i) => token.type === "literal" || (token.type === "any" && i === tokens.length - 1));
}

/**
 * SQLite JSON1 syntax: `uuid TEXT` key, `data TEXT` JSON document, `?n` placeholders
 */
export class SQLiteDialect implements SQLDialect {
  /**
   * Binary collation
   */
  readonly binaryCollation = "COLLATE BINARY";

  /** @override */
  placeholder(i: number): string {
    return `?${i}`;
  }

  /** @override */
  jsonParam(i: number): string {
    return `json(?${i})`;
  }

  /**
   * Booleans read as `true` / `false` (not 0 / 1), everything else as its text; NULL for missing and JSON null
   * @override
   */
  jsonText(path: string[]): string {
    const p = jsonPath(path);
    return `(CASE json_type(data, '${p}') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE CAST(data ->> '${p}' AS TEXT) END)`;
  }

  /** @override */
  jsonValue(path: string[]): string {
    return `data -> '${jsonPath(path)}'`;
  }

  /** @override */
  jsonValueOrNull(path: string[]): string {
    return `NULLIF(data -> '${jsonPath(path)}', 'null')`;
  }

  /** @override */
  keyText(key: string): string {
    this.checkKey(key);
    return `data ->> '$.${key}'`;
  }

  /** @override */
  isType(json: string, type: JSONType): string {
    switch (type) {
      case "number":
        return `json_type(${json}) IN ('integer', 'real')`;
      case "string":
        return `json_type(${json}) = 'text'`;
      case "boolean":
        return `json_type(${json}) IN ('true', 'false')`;
      default:
        return `json_type(${json}) = '${type}'`;
    }
  }

  /** @override */
  asNumber(json: string): string {
    return `(${json} ->> '$')`;
  }

  /** @override */
  asString(json: string): string {
    return `(${json} ->> '$')`;
  }

  /** @override */
  typedAttribute(_text: string, json: string, type: "number" | "boolean"): string {
    return `(CASE WHEN ${this.isType(json, type)} THEN ${json} ->> '$' END)`;
  }

  /** @override */
  distinctFrom(left: string, right: string): string {
    return `${left} IS NOT ${right}`;
  }

  /** @override */
  contains(json: string, value: string | number | boolean): string {
    const literal =
      typeof value === "string" ? sqlValue(value) : typeof value === "boolean" ? (value ? "1" : "0") : String(value);
    const type =
      typeof value === "string"
        ? "type = 'text'"
        : typeof value === "boolean"
          ? `type = '${value}'`
          : "type IN ('integer', 'real')";
    return `(json_type(${json}) = 'array' AND EXISTS (SELECT 1 FROM json_each(${json}) WHERE value = ${literal} AND ${type}))`;
  }

  /**
   * A prefix is a GLOB, which can use an index; any other pattern is matched by {@link LIKE_FUNCTION}
   * @override
   */
  like(text: string, pattern: string): string {
    if (!isPrefixPattern(pattern)) {
      return `${LIKE_FUNCTION}(${text}, ${sqlValue(pattern)})`;
    }
    return `${text} GLOB ${sqlValue(globPattern(pattern))}`;
  }

  /** @override */
  createTable(table: string): string {
    return `CREATE TABLE IF NOT EXISTS ${table} (uuid TEXT NOT NULL PRIMARY KEY, data TEXT NOT NULL CHECK (json_valid(data)))`;
  }

  /**
   * SQLITE_CONSTRAINT_PRIMARYKEY (1555) or SQLITE_CONSTRAINT_UNIQUE (2067)
   * @override
   */
  isUniqueViolation(err: unknown): boolean {
    const e = err as any;
    return (
      typeof e === "object" && e !== null && e.code === "ERR_SQLITE_ERROR" && (e.errcode === 1555 || e.errcode === 2067)
    );
  }

  /** @override */
  hasStoredType(): string {
    return `json_type(data, '$.__type') IS NOT NULL`;
  }

  /** @override */
  keptType(mapParam: number): string {
    return `COALESCE(json(?${mapParam}) ->> NULLIF(lower(data ->> '$.__type'), ''), data ->> '$.__type')`;
  }

  /** @override */
  withStoredType(json: string, type: string): string {
    return `json_set(${json}, '$.__type', ${type})`;
  }

  /**
   * One `json_set` pair per top-level key (`json_patch` would drop null values and merge nested objects)
   * @override
   */
  shallowMerge(json: string, patch: Record<string, any>, args: any[]): string {
    const pairs: string[] = [];
    // What the model stores, not its own properties: its `toJSON()` seals values, and gives the dates
    for (const [key, value] of Object.entries(JSON.parse(JSON.stringify(patch ?? {})))) {
      this.checkKey(key);
      args.push(JSON.stringify(value));
      pairs.push(`'$.${key}', json(?${args.length})`);
    }
    return pairs.length ? `json_set(${json}, ${pairs.join(", ")})` : json;
  }

  /**
   * `json_set` creates the objects missing on the way of a path, and writes nothing below a value that is not an
   * object: what is on the way is set first, shortest path first, from the stored document. The paths are bound, their
   * keys written as JSON texts, which is how a JSON1 path reads a quoted key
   * @override
   */
  patchDocument(json: string, patch: Record<string, any>, args: any[]): string {
    const { attributes, removed, paths } = readPatch(patch ?? {});
    const bind = (path: string[]) => {
      args.push(`$.${path.map(key => JSON.stringify(key)).join(".")}`);
      return `?${args.length}`;
    };
    const written = paths.filter(({ value }) => value !== undefined);
    const parents = new Map<string, string[]>();
    for (const { path } of written) {
      for (let depth = 1; depth < path.length; depth++) {
        const parent = path.slice(0, depth);
        parents.set(JSON.stringify(parent), parent);
      }
    }
    let expression = json;
    if (parents.size) {
      const pairs = [...parents.values()]
        .sort((a, b) => a.length - b.length)
        .map(parent => {
          const bound = bind(parent);
          return `${bound}, json(CASE WHEN json_type(${json}, ${bound}) = 'object' THEN json_extract(${json}, ${bound}) ELSE '{}' END)`;
        });
      expression = `json_set(${json}, ${pairs.join(", ")})`;
    }
    expression = this.shallowMerge(expression, attributes, args);
    if (written.length) {
      const pairs = written.map(({ path, value }) => {
        const bound = bind(path);
        args.push(JSON.stringify(value));
        return `${bound}, json(?${args.length})`;
      });
      expression = `json_set(${expression}, ${pairs.join(", ")})`;
    }
    const gone = [...removed.map(key => [key]), ...paths.filter(({ value }) => value === undefined).map(p => p.path)];
    return gone.length ? `json_remove(${expression}, ${gone.map(bind).join(", ")})` : expression;
  }

  /** @override */
  removeKey(attribute: string, args: any[]): string {
    this.checkKey(attribute);
    args.push(attribute);
    return `json_remove(data, '$.' || ?${args.length})`;
  }

  /** @override */
  setUpdatedAt(expression: string, updated: UpdatedAt | undefined): string {
    if (!updated) return expression;
    this.checkKey(updated.attribute);
    return `json_set(${expression}, '$.${updated.attribute}', ${sqlString(updated.date)})`;
  }

  /** @override */
  increment(entries: { property: string; value: number }[], updated: UpdatedAt | undefined, args: any[]): string {
    const pairs = entries.map(({ property, value }) => {
      this.checkKey(property);
      args.push(value);
      return `'$.${property}', COALESCE(data ->> '$.${property}', 0) + ?${args.length}`;
    });
    return this.setUpdatedAt(`json_set(data, ${pairs.join(", ")})`, updated);
  }

  /**
   * An index at or beyond the end appends (json_set ignores a path past the end), as PostgreSQL jsonb_set does
   * @override
   */
  setCollectionItem(attr: string, itemParam: number, index: number | undefined, updated?: UpdatedAt): string {
    this.checkKey(attr);
    const array = `COALESCE(data -> '$.${attr}', '[]')`;
    const append = `json_insert(${array}, '$[#]', json(?${itemParam}))`;
    const item =
      index === undefined
        ? append
        : `CASE WHEN json_array_length(${array}) > ${this.checkIndex(index)} THEN json_set(${array}, '$[${index}]', json(?${itemParam})) ELSE ${append} END`;
    return this.setUpdatedAt(`json_set(data, '$.${attr}', json(${item}))`, updated);
  }

  /** @override */
  removeCollectionItem(attr: string, index: number, updated?: UpdatedAt): string {
    this.checkKey(attr);
    return this.setUpdatedAt(
      `json_set(data, '$.${attr}', json_remove(COALESCE(data -> '$.${attr}', '[]'), '$[${this.checkIndex(index)}]'))`,
      updated
    );
  }

  /**
   * Without an index (an append with a condition) the condition never matches, as on the other stores
   * @override
   */
  collectionItemCondition(attr: string, index: number | undefined, field: string, valueParam: number): string {
    this.checkKey(attr);
    this.checkKey(field);
    if (index === undefined) {
      return `0 = ?${valueParam}`;
    }
    return `data ->> '$.${attr}[${this.checkIndex(index)}].${field}' = ?${valueParam}`;
  }

  /**
   * One json_set: parents of dotted targets made objects (read from the stored row: a statement never sets a field
   * and one of its children), then the values. An array index beyond the end of an existing array is not applied
   * (json_set ignores a path past the end).
   * @override
   */
  bulkAssign(_table: string, assignments: { field: string; value: any }[], args: any[]): string {
    const pairs: string[] = [];
    const ensured = new Set<string>();
    for (const { field, value } of assignments) {
      const segments = field.split(".");
      for (let i = 1; i < segments.length; i++) {
        const parent = jsonPath(segments.slice(0, i));
        if (ensured.has(parent)) continue;
        ensured.add(parent);
        pairs.push(
          `'${parent}', json(COALESCE(CASE WHEN json_type(data, '${parent}') IN ('object', 'array') THEN data -> '${parent}' END, '{}'))`
        );
      }
      args.push(JSON.stringify(value));
      pairs.push(`'${jsonPath(segments)}', json(?${args.length})`);
    }
    return `json_set(data, ${pairs.join(", ")})`;
  }

  /** @override */
  backfillTypes(table: string): string {
    return `UPDATE ${table} SET data = json_set(data, '$.__type', ?1) WHERE data ->> '$.__type' IS NULL`;
  }

  /** @override */
  countStoredTypes(table: string): string {
    return `SELECT CASE WHEN json_type(data) IS NOT 'object' THEN ?1 WHEN json_type(data, '$.__type') = 'text' AND data ->> '$.__type' <> '' THEN data ->> '$.__type' ELSE ?2 END AS type, count(*) AS n FROM ${table} GROUP BY 1`;
  }

  /** @override */
  isObjectRow(): string {
    return `json_type(data) = 'object'`;
  }

  /**
   * The data column is JSON text
   * @override
   */
  decode(value: any): any {
    return typeof value === "string" ? JSON.parse(value) : value;
  }

  /**
   * Check key
   * @param key - a top-level key written inside a JSON path literal
   */
  protected checkKey(key: string): void {
    if (!KEY.test(key)) {
      throw new Error(`Invalid attribute: ${key}`);
    }
  }

  /**
   * Check index
   * @param index - an array index written inside a JSON path literal
   * @returns the index
   */
  protected checkIndex(index: number): number {
    if (!Number.isInteger(index) || index < 0) {
      throw new Error(`Invalid index: ${index}`);
    }
    return index;
  }
}
