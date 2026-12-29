import type { JSONType, SQLClient, SQLDialect, UpdatedAt } from "@webda/sql";
import pg from "pg";
import { readPatch, sqlString, sqlValue } from "@webda/sql";
import * as WebdaQL from "@webda/ql";
import { parseQualifiedName, quoteIdent } from "./identifiers.js";

const KEY = /^[A-Za-z0-9_]+$/;

/**
 * PostgreSQL JSONB syntax: `uuid VARCHAR(255)` key, `data jsonb` document, `$n` placeholders
 */
export class PostgresDialect implements SQLDialect {
  /**
   * Binary collation
   */
  readonly binaryCollation = `COLLATE "C"`;

  /** @override the cast accepts the tables whose key is a `uuid`, which has no collation */
  binaryText(column: string): string {
    return `CAST(${column} AS text) COLLATE "C"`;
  }

  /** @override */
  placeholder(i: number): string {
    return `$${i}`;
  }

  /** @override */
  jsonParam(i: number): string {
    return `$${i}::jsonb`;
  }

  /** @override */
  jsonText(path: string[]): string {
    return `data#>>'{${this.checkPath(path).join(",")}}'`;
  }

  /** @override */
  jsonValue(path: string[]): string {
    return `data#>'{${this.checkPath(path).join(",")}}'`;
  }

  /** @override */
  jsonValueOrNull(path: string[]): string {
    return `NULLIF(data #> '{${this.checkPath(path).join(",")}}', 'null'::jsonb)`;
  }

  /** @override */
  keyText(key: string): string {
    this.checkKey(key);
    return `data->>'${key}'`;
  }

  /** @override */
  isType(json: string, type: JSONType): string {
    return `jsonb_typeof(${json}) = '${type}'`;
  }

  /** @override */
  asNumber(json: string): string {
    return `(${json})::numeric`;
  }

  /** @override */
  asString(json: string): string {
    return `${json} #>> '{}'`;
  }

  /** @override */
  typedAttribute(text: string, json: string, type: "number" | "boolean"): string {
    return `(CASE WHEN jsonb_typeof(${json}) = '${type}' THEN (${text})::${type === "number" ? "numeric" : "boolean"} END)`;
  }

  /** @override */
  distinctFrom(left: string, right: string): string {
    return `${left} IS DISTINCT FROM ${right}`;
  }

  /** @override */
  contains(json: string, value: string | number | boolean): string {
    return `(CASE WHEN jsonb_typeof(${json}) = 'array' THEN ${json} END) @> ${sqlValue(JSON.stringify([value]))}::jsonb`;
  }

  /**
   * The pattern is written again with `!` as its escape character: the wildcards are the ones
   * `WebdaQL.parseLikePattern` reads, as the in-memory matcher does, and a backslash is an ordinary character
   * @override
   */
  like(text: string, pattern: string): string {
    const rendered = WebdaQL.renderLikePattern(pattern, {
      any: "%",
      one: "_",
      literal: char => (char === "%" || char === "_" || char === "!" ? `!${char}` : char)
    });
    return `${text} LIKE ${sqlValue(rendered)} ESCAPE '!'`;
  }

  /** @override */
  createTable(table: string): string {
    // A constraint name cannot be schema-qualified: it is built from the table name alone
    const constraint = quoteIdent(`${parseQualifiedName(table).name}_pkey`);
    return `CREATE TABLE IF NOT EXISTS ${table} (uuid VARCHAR(255) NOT NULL, data jsonb, CONSTRAINT ${constraint} PRIMARY KEY (uuid))`;
  }

  /**
   * duplicate_table, or a unique violation in the system catalogs: two connections create the same table, its row type,
   * its sequence or its index
   * @override
   */
  isCreatedMeanwhile(err: unknown): boolean {
    const { code, schema } = (err ?? {}) as { code?: string; schema?: string };
    return code === "42P07" || (code === "23505" && schema === "pg_catalog");
  }

  /**
   * character_not_in_repertoire or untranslatable_character: PostgreSQL stores no NUL character. In the statement
   * itself, as in a filter of a query, it ends the text sent to the server
   * @override
   */
  isRefusedText(err: unknown, statement: string): boolean {
    const { code } = (err ?? {}) as { code?: string };
    return code === "22021" || code === "22P05" || (code !== undefined && statement.includes("\0"));
  }

  /**
   * unique_violation
   * @override
   */
  isUniqueViolation(err: unknown): boolean {
    return typeof err === "object" && err !== null && "code" in err && (err as any).code === "23505";
  }

  /** @override */
  hasStoredType(): string {
    return `data ? '__type'`;
  }

  /** @override */
  keptType(mapParam: number): string {
    return `COALESCE($${mapParam}::jsonb -> lower(data->>'__type'), data->'__type')`;
  }

  /** @override */
  withStoredType(json: string, type: string): string {
    return `${json} || jsonb_build_object('__type', ${type})`;
  }

  /** @override */
  shallowMerge(json: string, patch: Record<string, any>, args: any[]): string {
    args.push(JSON.stringify(patch));
    return `${json} || $${args.length}::jsonb`;
  }

  /**
   * `jsonb_set` only creates the last key of a path: the objects missing on the way are set first, shortest path
   * first, from the stored document
   * @override
   */
  patchDocument(json: string, patch: Record<string, any>, args: any[]): string {
    const { attributes, removed, paths } = readPatch(patch ?? {});
    const bind = (path: string[]) => {
      args.push(path);
      return `$${args.length}::text[]`;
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
    for (const parent of [...parents.values()].sort((a, b) => a.length - b.length)) {
      const bound = bind(parent);
      const stored = `${json} #> ${bound}`;
      expression = `jsonb_set(${expression}, ${bound}, CASE WHEN jsonb_typeof(${stored}) = 'object' THEN ${stored} ELSE '{}'::jsonb END)`;
    }
    const gone = [...removed.map(key => [key]), ...paths.filter(({ value }) => value === undefined).map(p => p.path)];
    expression = this.shallowMerge(expression, attributes, args);
    // `||` binds less than the operators that follow
    if (written.length || gone.length) expression = `(${expression})`;
    for (const { path, value } of written) {
      const bound = bind(path);
      args.push(JSON.stringify(value));
      expression = `jsonb_set(${expression}, ${bound}, $${args.length}::jsonb)`;
    }
    for (const path of gone) {
      const bound = bind(path);
      // `#-` refuses a key in a list: nothing is removed from what is not an object
      const target =
        path.length === 1
          ? bound
          : `CASE WHEN jsonb_typeof(${json} #> ${bind(path.slice(0, -1))}) = 'object' THEN ${bound} ELSE '{}'::text[] END`;
      expression = `(${expression} #- ${target})`;
    }
    return expression;
  }

  /** @override */
  removeKey(attribute: string, args: any[]): string {
    args.push(attribute);
    return `data - $${args.length}`;
  }

  /** @override */
  setUpdatedAt(expression: string, updated: UpdatedAt | undefined): string {
    if (!updated) return expression;
    this.checkKey(updated.attribute);
    return `jsonb_set(${expression}, '{${updated.attribute}}', ${sqlString(`"${updated.date}"`)}::jsonb)`;
  }

  /** @override */
  increment(entries: { property: string; value: number }[], updated: UpdatedAt | undefined, args: any[]): string {
    let data = "data";
    for (const p of entries) {
      this.checkKey(p.property);
      args.push(p.value);
      data = `jsonb_set(${data}, '{${p.property}}', (COALESCE(data->>'${p.property}','0')::int + $${args.length})::text::jsonb)::jsonb`;
    }
    return this.setUpdatedAt(data, updated);
  }

  /** @override */
  setCollectionItem(attr: string, itemParam: number, index: number | undefined, updated?: UpdatedAt): string {
    this.checkKey(attr);
    let q = `jsonb_set(data::jsonb, array['${attr}'],`;
    if (index === undefined) {
      q += `COALESCE((data->'${attr}')::jsonb, '[]'::jsonb) || jsonb_build_array($${itemParam}::jsonb))::jsonb`;
    } else {
      q += `jsonb_set(COALESCE((data->'${attr}')::jsonb, '[]'::jsonb), '{${this.checkIndex(index)}}', $${itemParam}::jsonb)::jsonb)`;
    }
    return this.setUpdatedAt(q, updated);
  }

  /** @override */
  removeCollectionItem(attr: string, index: number, updated?: UpdatedAt): string {
    this.checkKey(attr);
    return this.setUpdatedAt(
      `jsonb_set(data::jsonb, array['${attr}'], COALESCE(((data->'${attr}')::jsonb - ${this.checkIndex(index)}), '[]'::jsonb))::jsonb`,
      updated
    );
  }

  /** @override */
  collectionItemCondition(attr: string, index: number | undefined, field: string, valueParam: number): string {
    this.checkKey(attr);
    this.checkKey(field);
    if (index === undefined) {
      return `(data#>>'{${attr}, undefined}')::jsonb->>'${field}'=$${valueParam}`;
    }
    return `(data#>>'{${attr}, ${this.checkIndex(index)}}')::jsonb->>'${field}'=$${valueParam}`;
  }

  /**
   * One step per jsonb_set, each reading the previous one (d0 is the row data): the SQL stays linear in size
   * @override
   */
  bulkAssign(table: string, assignments: { field: string; value: any }[], values: any[]): string {
    const steps: string[] = [];
    const ensured = new Set<string>();
    for (const { field, value } of assignments) {
      const segments = field.split(".");
      // Make every parent of a dotted target an object, keeping an existing object or array (a numeric segment
      // then indexes the array)
      for (let i = 1; i < segments.length; i++) {
        const parent = segments.slice(0, i);
        if (ensured.has(parent.join("."))) continue;
        ensured.add(parent.join("."));
        values.push(parent);
        const d = `d${steps.length}`;
        const path = `$${values.length}::text[]`;
        steps.push(
          `jsonb_set(${d}, ${path}, CASE WHEN jsonb_typeof(${d} #> ${path}) IN ('object', 'array') THEN ${d} #> ${path} ELSE '{}'::jsonb END, true)`
        );
      }
      values.push(segments, JSON.stringify(value));
      steps.push(`jsonb_set(d${steps.length}, $${values.length - 1}::text[], $${values.length}::jsonb, true)`);
    }
    return `(SELECT d${steps.length} FROM (SELECT ${table}.data AS d0) s0${steps
      .map((step, i) => ` CROSS JOIN LATERAL (SELECT ${step} AS d${i + 1}) s${i + 1}`)
      .join("")})`;
  }

  /** @override */
  backfillTypes(table: string): string {
    return `UPDATE ${table} SET data = data || jsonb_build_object('__type', $1::text) WHERE data->>'__type' IS NULL`;
  }

  /** @override */
  countStoredTypes(table: string): string {
    return `SELECT CASE WHEN jsonb_typeof(data) IS DISTINCT FROM 'object' THEN $1
          WHEN jsonb_typeof(data->'__type') = 'string' AND data->>'__type' <> '' THEN data->>'__type'
          ELSE $2 END AS type, count(*)::int AS n FROM ${table} GROUP BY 1`;
  }

  /** @override */
  isObjectRow(): string {
    return `jsonb_typeof(data) = 'object'`;
  }

  /**
   * `statement_timeout`, for this statement alone: a pool runs it in a read-only transaction on one connection; a
   * client given for a transaction gets its default back afterwards
   * @override
   */
  async queryWithin(
    client: SQLClient | pg.Pool,
    timeout: number,
    q: string,
    values: any[]
  ): Promise<{ rows: any[]; rowCount: number } | undefined> {
    if (!(client instanceof pg.Pool) && client.withConnection) {
      // SET LOCAL only counts in a transaction: the statements of the others wait until its end
      return client.withConnection(own => this.queryWithin(own, timeout, q, values));
    }
    const limit = `SET LOCAL statement_timeout = ${Math.floor(timeout)}`;
    const pooled = client instanceof pg.Pool ? await client.connect() : undefined;
    const connection = <SQLClient>(pooled ?? client);
    // The pool only listens to the errors of its idle clients: a lost connection fails the pending statement anyway
    const onError = () => {};
    pooled?.on("error", onError);
    let failure: unknown;
    try {
      await connection.query(pooled ? `BEGIN READ ONLY; ${limit}` : limit);
      const res = await connection.query(q, values);
      await connection.query(pooled ? "COMMIT" : "SET LOCAL statement_timeout = DEFAULT");
      return res;
    } catch (err: any) {
      failure = err;
      // query_canceled
      if (err?.code === "57014") {
        return undefined;
      }
      throw err;
    } finally {
      if (pooled) {
        // A failed rollback leaves a connection in an unknown state: it is closed rather than given back
        const broken =
          failure !== undefined &&
          (await pooled.query("ROLLBACK").then(
            () => false,
            () => true
          ));
        pooled.off("error", onError);
        pooled.release(broken);
      }
    }
  }

  /**
   * pg parses jsonb columns
   * @override
   */
  decode(value: any): any {
    return value;
  }

  /**
   * Check key
   * @param key - a key segment written inside a JSON path literal
   */
  protected checkKey(key: string): void {
    if (!KEY.test(key)) {
      throw new Error(`Invalid attribute: ${key}`);
    }
  }

  /**
   * Check path
   * @param path - path segments written inside a JSON path literal
   * @returns the validated segments
   */
  protected checkPath(path: string[]): string[] {
    for (const segment of path) {
      this.checkKey(segment);
    }
    return path;
  }

  /**
   * Check index
   * @param index - an array index written inside a JSON path literal
   * @returns the validated index
   */
  protected checkIndex(index: number): number {
    if (!Number.isInteger(index) || index < 0) {
      throw new Error(`Invalid index: ${index}`);
    }
    return index;
  }
}
