import {
  WebdaError,
  AlreadyExistsError,
  MemoryRepository,
  StoreNotFoundError,
  UpdateConditionFailError,
  withStoredForm
} from "@webda/core";
import type { CountResult, ModelClass } from "@webda/core";
import {
  keyToken,
  type PageStart,
  ModelNotFoundError,
  NotANumberError,
  readPageToken,
  scanBudget,
  ScanLimitError,
  WEBDA3_ROOT_IDENTIFIER
} from "@webda/models";
import * as WebdaQL from "@webda/ql";
import type { AggregationQuery, AggregationResult } from "@webda/ql";
import { SQLComparisonExpression } from "./comparison.js";
import type { SQLClient, SQLDialect, UpdatedAt } from "./dialect.js";
import { bindValues, createIfMissing, mapStatementError, sqlString } from "./dialect.js";

/**
 * Least time given to a read, in milliseconds: a query whose time is spent still gets a chance to end
 */
const MIN_READ_TIME = 100;

/**
 * SQL-backed repository for a single model class: one JSON `data` column per `uuid` row.
 *
 * Every statement is assembled from the fragments of a {@link SQLDialect}, so the same logic runs on every engine.
 * The inherited MemoryRepository serialize/deserialize helpers are reused for JSON to model-instance conversion.
 */
export class SQLRepository<T extends ModelClass> extends MemoryRepository<T> {
  /**
   * Create a new SQLRepository.
   * @param model - the model class
   * @param pks - primary key field names
   * @param client - the client, or a function returning the store's current one: the repository then follows the
   *   client the store connects in `init()`, even when created before it or kept across a `stop()`
   * @param table - the table name
   * @param separator - composite key separator
   * @param prepare - awaited before every statement (e.g. to ensure the table exists)
   * @param tableModel - identifier of the model the table was declared for: rows without `__type` (written before
   *   stamping) belong to it. Defaults to the topmost ancestor of `model` carrying metadata.
   * @param dialect - the engine syntax
   * @param transactionClient - the client of the transaction active in the current async chain, undefined outside
   *   one: the statements (DDL excepted) run on it rather than on `client`
   */
  constructor(
    model: T,
    pks: string[],
    client: SQLClient | (() => SQLClient | undefined),
    protected readonly table: string,
    separator: string | undefined,
    prepare: (() => Promise<void>) | undefined,
    tableModel: string | undefined,
    protected readonly dialect: SQLDialect,
    transactionClient?: () => SQLClient | undefined
  ) {
    // Pass an empty Map — we do NOT use in-memory storage
    super(model, pks, separator, new Map<string, string>() as any);
    this.clientSource = client;
    this.prepare = prepare;
    this.tableModel = tableModel ?? SQLRepository.rootIdentifier(model);
    this.transactionClient = transactionClient;
  }

  /**
   * The client of the transaction active in the current async chain, undefined outside one
   */
  protected readonly transactionClient?: () => SQLClient | undefined;

  /**
   * Awaited before every statement (e.g. to ensure the table exists)
   */
  protected readonly prepare?: () => Promise<void>;

  /**
   * The client, or the function resolving the store's current one
   */
  private readonly clientSource: SQLClient | (() => SQLClient | undefined);

  /**
   * Identifier of the model the table was declared for: unstamped rows belong to it
   */
  protected readonly tableModel?: string;

  /**
   * The client the statements run on
   *
   * Resolved on every access: a repository handed out before its store connected (Store.computeStores asks every
   * store for its repositories from the first store init) or kept across a stop()/init() cycle uses the current one.
   * @returns the client
   * @throws when the store has no client, i.e. is not initialized or is stopped
   */
  protected get client(): SQLClient {
    const client = typeof this.clientSource === "function" ? this.clientSource() : this.clientSource;
    if (!client) {
      throw new WebdaError.CodeError(
        "SQL_ERROR",
        `No SQL client for table ${this.table}: the store is not initialized`
      );
    }
    return client;
  }

  /**
   * Return the identifier of its topmost ancestor (itself included) carrying metadata
   * @param model - a model class
   * @returns the identifier of its topmost ancestor (itself included) carrying metadata
   */
  static rootIdentifier(model: any): string | undefined {
    let root: string | undefined;
    for (let clazz = model; clazz && clazz !== Function.prototype; clazz = Object.getPrototypeOf(clazz)) {
      if (Object.prototype.hasOwnProperty.call(clazz, "Metadata") && clazz.Metadata?.Identifier) {
        root = clazz.Metadata.Identifier;
      }
    }
    return root;
  }

  /**
   * Stamp the rows written before `__type` stamping with the table model: they keep belonging to it, and a later
   * change of the table model cannot reassign them
   *
   * Idempotent; only the repository of the table model writes. Equivalent SQL (PostgreSQL):
   * `UPDATE <table> SET data = data || jsonb_build_object('__type', '<table model>') WHERE data->>'__type' IS NULL`.
   * @returns the number of rows stamped
   */
  async backfillTypes(): Promise<number> {
    const own = (this.model as any)?.Metadata?.Identifier;
    if (!own || own !== this.tableModel) {
      return 0;
    }
    return (await this.execute(this.dialect.backfillTypes(this.table), [own])).rowCount;
  }

  /**
   * The backing table name for this repository's model.
   * @returns the table name
   * @internal Not part of the @webda/models Repository interface.
   */
  getTable(): string {
    return this.table;
  }

  /**
   * Ensure the backing table for this repository's model exists.
   * Owns the per-model DDL of the store: it runs on the store client, never in an operation transaction (a rollback
   * would leave the table missing while the store believes it created).
   * @internal Not part of the @webda/models Repository interface.
   */
  async setupTable(): Promise<void> {
    await createIfMissing(this.client, this.dialect, this.dialect.createTable(this.table));
  }

  /**
   * Run a statement once {@link prepare} has resolved: on the transaction of the current async chain when there is
   * one, otherwise on the store client.
   * @param q - the SQL statement
   * @param values - the statement parameters
   * @returns the raw query result
   */
  protected async execute(q: string, values?: any[]): Promise<{ rows: any[]; rowCount: number }> {
    await this.prepare?.();
    try {
      return await (this.transactionClient?.() ?? this.client).query(q, values);
    } catch (err) {
      throw mapStatementError(this.dialect, q, err);
    }
  }

  /**
   * Run a read a client may have written: within the time left to its query when the engine can stop a statement
   * @param q - the SQL statement
   * @param values - the statement parameters
   * @returns the raw query result
   * @throws ScanLimitError when the engine stopped the statement
   */
  protected async executeRead(q: string, values: any[]): Promise<{ rows: any[]; rowCount: number }> {
    const budget = scanBudget();
    if (!budget || !this.dialect.queryWithin) {
      return this.execute(q, values);
    }
    await this.prepare?.();
    const timeout = Math.max(MIN_READ_TIME, Math.ceil(budget.remainingTime));
    let res: { rows: any[]; rowCount: number } | undefined;
    try {
      res = await this.dialect.queryWithin(this.transactionClient?.() ?? this.client, timeout, q, values);
    } catch (err) {
      throw mapStatementError(this.dialect, q, err);
    }
    if (!res) {
      throw new ScanLimitError(`Query longer than ${budget.limits.maxTime} ms`);
    }
    return res;
  }

  /**
   * Map an expression attribute path array to the SQL text of the value
   * @param attribute - the attribute path
   * @returns the SQL expression
   */
  mapExpressionAttribute(attribute: string[]): string {
    return this.dialect.jsonText(this.checkPath(attribute));
  }

  /**
   * Map an expression attribute path array to its JSON value (not its text)
   * @param attribute - the attribute path
   * @returns the SQL expression
   */
  mapJsonAttribute(attribute: string[]): string {
    return this.dialect.jsonValue(this.checkPath(attribute));
  }

  /**
   * Check the segments of a path written inside a SQL literal: letters, digits and `_`, like WebdaQL identifiers
   * @param attribute - the attribute path
   * @returns the validated segments
   * @throws Error for any other character
   */
  protected checkPath(attribute: string[]): string[] {
    if (attribute.some(segment => !/^[A-Za-z0-9_]+$/.test(segment))) {
      throw new Error(`Invalid attribute path: ${JSON.stringify(attribute)}`);
    }
    return attribute;
  }

  /**
   * SQL text of a field, for write conditions: the JSON key here, a column in a relational table
   * @param field - the field name, dotted for a nested one
   * @returns the SQL expression
   */
  protected fieldText(field: string): string {
    return field.includes(".") ? this.dialect.jsonText(field.split(".")) : this.dialect.keyText(field);
  }

  /**
   * SQL text of the stored `__type` of a row: the JSON key here, the `__type` column in a relational table
   * @returns the SQL expression
   */
  protected typeText(): string {
    return this.dialect.keyText("__type");
  }

  /**
   * Columns identifying a row: `uuid` here, the primary key columns in a relational table
   * @returns the column names
   */
  protected keyColumns(): string[] {
    return ["uuid"];
  }

  /**
   * SQL condition restricting rows to this model and its subclasses, whatever form their `__type` has (Webda 3 short,
   * lower-case and aliased types included); rows without a stamp (written before stamping) and rows typed as a
   * strict ancestor of the table model belong to the table model and its ancestors
   * @param byKey - whether the row is selected by its key: a row whose type tells no model is then reached by any model
   * @returns the condition, undefined for a model without metadata
   */
  protected getClassCondition(byKey: boolean = false): string | undefined {
    const ids = this.buildClassFilterIdentifiers();
    if (!ids) {
      return undefined;
    }
    // Stored types resolve case-insensitively (`WEBDA/USER` is `Webda/User`)
    const accepted = [...new Set([...ids, ...this.acceptedTypes()].map(name => name.toLowerCase()))];
    const typeText = this.typeText();
    const typed = `lower(${typeText}) IN (${accepted.map(sqlString).join(", ")})`;
    // Unstamped rows belong to the table model: its repository and its ancestors' see them, a subclass never does
    const ancestors = new Set(byKey ? this.undeterminedTypes().filter(Boolean) : []);
    if (this.tableModel && ids.includes(this.tableModel)) {
      Object.keys(this.rootAncestorTypes()).forEach(type => ancestors.add(type));
    } else if (!byKey) {
      return `(${typed})`;
    }
    return `(${typed} OR ${typeText} IS NULL OR ${typeText} = ''${
      ancestors.size
        ? ` OR lower(${typeText}) IN (${[...new Set([...ancestors].map(type => type.toLowerCase()))].map(sqlString).join(", ")})`
        : ""
    })`;
  }

  /**
   * The class of the table model, when it is this model or one of its subclasses
   * @returns the class, undefined when the table model is unknown or outside the model family
   */
  protected tableModelClass(): any {
    if (!this.tableModel || !(this.model as any)?.Metadata?.Identifier) {
      return undefined;
    }
    return this.typeResolver()
      .family(this.model)
      .find(clazz => (clazz as any).Metadata?.Identifier === this.tableModel);
  }

  /**
   * Stored types naming a strict ancestor of the table model (e.g. `CoreModel` in a table of an application model):
   * such rows belong to the table model, like unstamped rows
   * @returns the current identifier of the table model by lower-cased stored type, empty when this model does not own
   *   the table
   */
  protected rootAncestorTypes(): Record<string, string> {
    const root = this.tableModelClass();
    const types: Record<string, string> = {};
    if (!root) {
      return types;
    }
    const resolver = this.typeResolver();
    for (let clazz = Object.getPrototypeOf(root); clazz && clazz !== Function.prototype;) {
      if (Object.prototype.hasOwnProperty.call(clazz, "Metadata") && clazz.Metadata?.Identifier) {
        const names = resolver.knows(clazz) ? resolver.acceptedTypes(clazz) : [clazz.Metadata.Identifier];
        for (const name of names) {
          if (!resolver.knows(clazz) || resolver.resolveStoredType(name) === clazz) {
            types[name.toLowerCase()] = this.tableModel!;
          }
        }
      }
      clazz = Object.getPrototypeOf(clazz);
    }
    // Webda 3 rows typed as its base model belong to the table model even when it does not extend it
    const webda3Root = resolver.resolveStoredType(WEBDA3_ROOT_IDENTIFIER);
    if (webda3Root && resolver.isTableRootAncestor(root, webda3Root) && !(root.prototype instanceof webda3Root)) {
      for (const name of resolver.acceptedTypes(webda3Root)) {
        if (resolver.resolveStoredType(name) === webda3Root) {
          types[name.toLowerCase()] = this.tableModel!;
        }
      }
    }
    return types;
  }

  /**
   * Stored types to rewrite when a row of this model family is written: each legacy form (short, lower-case, alias)
   * to its current identifier, and the ancestor types of the table model to the table model. A type which tells no
   * model is not in the map: the row keeps it.
   * @param declared - the type of the object written, which replaces the stored one
   * @returns the type to store by lower-cased stored type
   */
  protected legacyTypeMap(declared?: string): Record<string, string> {
    if (!(this.model as any)?.Metadata?.Identifier) {
      return {};
    }
    const resolver = this.typeResolver();
    const map: Record<string, string> = {};
    for (const [name, current] of Object.entries(this.rootAncestorTypes())) {
      if (!resolver.isUndetermined(name)) {
        map[name] = declared ?? current;
      }
    }
    for (const name of this.acceptedTypes()) {
      const resolved = resolver.resolveStoredType(name);
      const current = resolved
        ? (resolver.getIdentifier(resolved) ?? (resolved as any).Metadata?.Identifier)
        : undefined;
      if (current) {
        map[name.toLowerCase()] = declared ?? current;
      }
    }
    return map;
  }

  /**
   * SQL expression of the `__type` a written row keeps: its stored type, rewritten to the current identifier when it
   * is a legacy form of this model family
   * @param mapParam - position of the bound {@link legacyTypeMap} parameter
   * @returns the SQL expression
   */
  protected keptTypeExpression(mapParam: number): string {
    return this.dialect.keptType(mapParam);
  }

  /**
   * The stored form of an object or of a patch: its JSON form, with the critical attributes that only a store reads
   * @param value - what is written
   * @returns plain JSON data
   */
  protected toStoredData(value: any): any {
    return withStoredForm(() => JSON.parse(JSON.stringify(value)));
  }

  /**
   * The JSON stored for an object: its fields, and its declared type in `__type` (see {@link declaredType})
   * @param item - the object
   * @param fallbackType - the type to stamp when the object declares none
   * @returns the JSON text
   */
  protected toStoredJSON(item: any, fallbackType?: string): string {
    const data = this.toStoredData(item);
    // An enumerable `__type` key of plain data is never trusted
    delete data.__type;
    const type = this.declaredType(item) ?? fallbackType;
    if (type) {
      data.__type = type;
    }
    return JSON.stringify(data);
  }

  /**
   * Build a SQL WHERE sub-expression from a write-condition.
   *
   * An `undefined` or `null` expected value means the field is absent: it is matched with `IS NULL`, as `= NULL` is
   * never true in SQL (a missing key and a JSON null both read as NULL)
   * @param writeCondition - the expected value, or the list of them for a list of fields
   * @param writeConditionField - the field to check, dotted for a nested one, or a list of them
   * @param params - the existing params array (will be extended in place)
   * @returns the SQL AND clause
   */
  getQueryCondition(writeCondition: any, writeConditionField: string | string[], params: any[]): string {
    if (Array.isArray(writeConditionField)) {
      return writeConditionField.map((name, i) => this.getQueryCondition(writeCondition[i], name, params)).join("");
    }
    if (writeCondition === undefined || writeCondition === null) {
      return ` AND ${this.fieldText(writeConditionField)} IS NULL`;
    }
    const condition = writeCondition instanceof Date ? writeCondition.toISOString() : writeCondition;
    params.push(condition);
    return ` AND ${this.fieldText(writeConditionField)}=${this.dialect.placeholder(params.length)}`;
  }

  /**
   * SQL condition selecting the row of a key when it belongs to this model: neither the row of another model sharing
   * the table, nor the one of another key stored under the same former string form
   * @param located - the key given by `writeAt()`
   * @param args - the statement parameters, extended with the key
   * @returns the condition
   */
  protected rowCondition(located: any, args: any[]): string {
    args.push(this.getPrimaryKey(located).toString());
    const classCondition = this.getClassCondition(true);
    let condition = `uuid=${this.dialect.placeholder(args.length)}${classCondition ? ` AND ${classCondition}` : ""}`;
    for (const [field, value] of Object.entries(this.storedKeyFields(located))) {
      if (value !== null && typeof value === "object") {
        args.push(JSON.stringify(value));
        condition += ` AND ${this.mapJsonAttribute([field])}=${this.dialect.jsonParam(args.length)}`;
      } else {
        condition += this.getQueryCondition(value, field, args);
      }
    }
    return condition;
  }

  /**
   * SQL AND clause of the write condition of a collection item: see `matchesItemCondition`
   * @param key - the storage key, for the error
   * @param index - the index of the item, undefined to append
   * @param field - the field of the item to check, undefined to compare the item itself
   * @param expected - the expected value, `undefined` or `null` for an absent field
   * @param args - the statement parameters, extended with the expected value
   * @param sql - the expressions of the collection
   * @param sql.equals - the field of the item equals a parameter
   * @param sql.text - text of a path from the item (empty for the item itself), NULL when missing
   * @returns the clause, empty without condition
   * @throws UpdateConditionFailError for the condition of an append: there is no item to check
   */
  protected getItemCondition(
    key: string,
    index: number | undefined,
    field: any,
    expected: any,
    args: any[],
    sql: { equals: (field: string, valueParam: number) => string; text: (path: string[]) => string }
  ): string {
    if (!this.hasItemCondition(field, expected)) {
      return "";
    }
    if (index === undefined) {
      throw new UpdateConditionFailError(key as any, String(field), expected);
    }
    if (field === undefined || field === null) {
      args.push(String(expected));
      return ` AND ${sql.text([])} = ${this.dialect.placeholder(args.length)}`;
    }
    if (expected === undefined || expected === null) {
      return ` AND ${sql.text([])} IS NOT NULL AND ${sql.text([String(field)])} IS NULL`;
    }
    args.push(expected);
    return ` AND ${sql.equals(String(field), args.length)}`;
  }

  /**
   * Run a raw SQL query and return typed results.
   * @param q - the SQL query (WHERE clause or full query)
   * @param values - the query parameters
   * @returns the raw query result
   */
  protected async sqlQuery(q: string, values: any[] = []): Promise<{ rows: any[]; rowCount: number }> {
    if (!q.startsWith("DELETE") && !q.startsWith("INSERT") && !q.startsWith("SELECT") && !q.startsWith("UPDATE")) {
      q = `SELECT * FROM ${this.table} WHERE ${q}`;
    }
    return this.execute(q, values);
  }

  /**
   * Deserialize a raw JSON object from the database into a model instance.
   * @param stored - the decoded JSON object of the data column; its `__type` stamp becomes a non-enumerable property
   * @returns the model instance
   */
  protected fromJSON(stored: any): InstanceType<T> {
    const { __type, ...data } = stored ?? {};
    const typed = typeof __type === "string" && __type !== "";
    // A row loads as the class its type resolves to (a Webda 3 form included): a subclass row as the subclass
    const clazz: any = (typed && this.findModelClass(__type)) || this.model;
    const instance = new clazz({}) as InstanceType<T>;
    if (typeof (instance as any).load === "function") {
      (instance as any).load(data);
    } else {
      Object.assign(instance as any, data);
    }
    if (__type !== undefined) {
      Object.defineProperty(instance, "__type", {
        // The current identifier of a legacy type, the stored value when it is unknown or ambiguous
        value: typed ? this.currentTypeOf(instance, __type) : __type,
        enumerable: false,
        configurable: true,
        writable: true
      });
    }
    return instance;
  }

  /** @override */
  async get(primaryKey: any): Promise<any> {
    return this.readAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const args: any[] = [];
      const res = await this.sqlQuery(`SELECT data FROM ${this.table} WHERE ${this.rowCondition(located, args)}`, args);
      if (res.rowCount === 0) {
        throw new ModelNotFoundError(key);
      }
      return this.fromJSON(this.dialect.decode(res.rows[0].data));
    });
  }

  /** @override */
  async getMany(primaryKeys: any[]): Promise<any[]> {
    const classCondition = this.getClassCondition(true);
    return this.getByGroups(
      primaryKeys,
      async keys => {
        const placeholders = keys.map((_, i) => this.dialect.placeholder(i + 1)).join(", ");
        const { rows } = await this.sqlQuery(
          `SELECT uuid, data FROM ${this.table} WHERE uuid IN (${placeholders})${classCondition ? ` AND ${classCondition}` : ""}`,
          keys
        );
        return new Map(rows.map(row => [row.uuid, row.data]));
      },
      data => this.fromJSON(this.dialect.decode(data))
    );
  }

  /** @override */
  async create(data: any, _save: boolean = true): Promise<any> {
    // Persist the built item: a primary key generated by the model (e.g. UuidModel)
    // must be the one stored in the row, not only the one used as key
    const item = this.buildItem(data);
    await this.createAt(item, async located => {
      const key = this.getPrimaryKey(located).toString();
      try {
        const p = (i: number) => this.dialect.placeholder(i);
        await this.execute(`INSERT INTO ${this.table}(uuid,data) VALUES(${p(1)}, ${p(2)})`, [
          key,
          this.toStoredJSON(item, (this.model as any).Metadata?.Identifier)
        ]);
      } catch (err) {
        // unique violation on the primary key: the object exists, never overwrite it
        if (this.dialect.isUniqueViolation(err)) {
          throw new AlreadyExistsError(key);
        }
        throw err;
      }
    });
    return item;
  }

  /** @override */
  async update(data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(data, async located => {
      const key = this.getPrimaryKey(located).toString();
      const { __type, ...fields } = JSON.parse(this.toStoredJSON(data));
      const args: any[] = [JSON.stringify(fields)];
      const d = this.dialect;
      const row = this.rowCondition(located, args);
      // An object gives its type to a row of the model. Plain data keeps the stored one: a write through a parent
      // repository never re-types a subclass row; a legacy form of it is written as the current identifier. A row whose
      // type tells no model keeps it, whatever is written
      args.push(JSON.stringify(this.legacyTypeMap(__type)));
      let q = `UPDATE ${this.table} SET data = CASE WHEN ${d.hasStoredType()} THEN ${d.withStoredType(d.jsonParam(1), this.keptTypeExpression(args.length))} ELSE ${d.jsonParam(1)} END WHERE ${row}`;
      if (conditionField) {
        q += this.getQueryCondition(condition, conditionField as string, args);
      }
      const res = await this.execute(q, args);
      if (res.rowCount === 0) {
        throw conditionField
          ? new UpdateConditionFailError(key as any, conditionField as string, condition)
          : new StoreNotFoundError(key as any, this.table);
      }
    });
  }

  /** @override */
  async patch(primaryKey: any, data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const d = this.dialect;
      const args: any[] = [];
      const merged = withStoredForm(() => d.patchDocument("data", this.withoutType(data ?? {}), args));
      const row = this.rowCondition(located, args);
      // A legacy form of the stored type is written as the current identifier
      args.push(JSON.stringify(this.legacyTypeMap()));
      let q = `UPDATE ${this.table} SET data = CASE WHEN ${d.hasStoredType()} THEN ${d.withStoredType(`(${merged})`, this.keptTypeExpression(args.length))} ELSE ${merged} END WHERE ${row}`;
      if (conditionField) {
        q += this.getQueryCondition(condition, conditionField as string, args);
      }
      const res = await this.execute(q, args);
      if (res.rowCount === 0) {
        throw conditionField
          ? new UpdateConditionFailError(key as any, conditionField as string, condition)
          : new StoreNotFoundError(key as any, this.table);
      }
    });
  }

  /** @override */
  async delete(primaryKey: any, conditionField?: any, condition?: any): Promise<void> {
    const deleted = this.writeAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const args: any[] = [];
      let q = `DELETE FROM ${this.table} WHERE ${this.rowCondition(located, args)}`;
      if (conditionField) {
        q += this.getQueryCondition(condition, conditionField as string, args);
      }
      const res = await this.execute(q, args);
      if (res.rowCount === 0) {
        throw conditionField
          ? new UpdateConditionFailError(key as any, conditionField as string, condition)
          : new StoreNotFoundError(key as any, this.table);
      }
    });
    await deleted.catch(err => {
      // Deleting a missing record is not an error
      if (conditionField || !(err instanceof StoreNotFoundError)) throw err;
    });
  }

  /** @override */
  async storedTypeAt(primaryKey: any): Promise<string | null | undefined> {
    const key = this.getPrimaryKey(primaryKey).toString();
    const res = await this.execute(
      `SELECT ${this.typeText()} AS type FROM ${this.table} WHERE uuid=${this.dialect.placeholder(1)}`,
      [key]
    );
    return res.rowCount === 0 ? undefined : (res.rows[0].type ?? null);
  }

  /** @override */
  async discardRow(primaryKey: any, type: string | null): Promise<void> {
    const args: any[] = [this.getPrimaryKey(primaryKey).toString(), ...(type === null ? [] : [type])];
    const p = (i: number) => this.dialect.placeholder(i);
    const typed = type === null ? "IS NULL" : `= ${p(2)}`;
    await this.execute(`DELETE FROM ${this.table} WHERE uuid=${p(1)} AND ${this.typeText()} ${typed}`, args);
  }

  /** @override */
  async exists(primaryKey: any): Promise<boolean> {
    return this.existsAt(primaryKey, async located => {
      const args: any[] = [];
      const res = await this.execute(`SELECT uuid FROM ${this.table} WHERE ${this.rowCondition(located, args)}`, args);
      return res.rowCount === 1;
    });
  }

  /**
   * The `@updatedAt` attribute of the model and the date of the write, for a partial update
   * @returns undefined when the model tags none
   */
  protected updatedAt(): UpdatedAt | undefined {
    const attribute = this.updatedAtAttribute();
    return attribute ? { attribute, date: new Date().toISOString() } : undefined;
  }

  /** @override */
  async removeAttribute(primaryKey: any, attribute: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const args: any[] = [];
      const removed = this.dialect.setUpdatedAt(this.dialect.removeKey(String(attribute), args), this.updatedAt());
      let q = `UPDATE ${this.table} SET data = ${removed} WHERE ${this.rowCondition(located, args)}`;
      if (conditionField) {
        q += this.getQueryCondition(condition, conditionField as string, args);
      }
      const res = await this.execute(q, args);
      if (res.rowCount === 0) {
        if (conditionField) {
          throw new UpdateConditionFailError(key as any, conditionField as string, condition);
        } else {
          throw new StoreNotFoundError(key as any, this.table);
        }
      }
    });
  }

  /**
   * One UPDATE: the row is only written while it holds the expected string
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
      // Not a path the dialects can write in a statement
      return undefined;
    }
    return this.setAt(primaryKey, async located => {
      const args: any[] = [];
      const data = this.dialect.bulkAssign(this.table, [{ field: segments.join("."), value }], args);
      const row = this.rowCondition(located, args);
      args.push(expected);
      const res = await this.execute(
        `UPDATE ${this.table} SET data = ${data} WHERE ${row} AND ${this.mapExpressionAttribute(segments)}=${this.dialect.placeholder(args.length)}`,
        args
      );
      return res.rowCount === 1;
    });
  }

  /** @override */
  async incrementAttributes(primaryKey: any, info: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const args: any[] = [];
      const entries: Array<{ property: string; value: number }> = Array.isArray(info)
        ? info.map((e: any) =>
            typeof e === "string" ? { property: e, value: 1 } : { property: e.property, value: e.value ?? 1 }
          )
        : Object.entries(info).map(([property, value]) => ({ property: String(property), value: value as number }));
      let q = `UPDATE ${this.table} SET data = ${this.dialect.increment(entries, this.updatedAt(), args)} WHERE ${this.rowCondition(located, args)}`;
      // An increment only adds to a number: the text of any other value is not read as one
      const numbers = entries
        .map(({ property }) => this.dialect.jsonValueOrNull([property]))
        .map(x => `(${x} IS NULL OR ${this.dialect.isType(x, "number")})`)
        .join(" AND ");
      q += ` AND ${numbers}`;
      if (conditionField) {
        q += this.getQueryCondition(condition, conditionField as string, args);
      }
      const res = await this.execute(q, args);
      if (res.rowCount === 0) {
        const row: any[] = [];
        const refused = await this.executeRead(
          `SELECT uuid FROM ${this.table} WHERE ${this.rowCondition(located, row)} AND NOT (${numbers})`,
          row
        );
        if (refused.rows.length) {
          throw new NotANumberError(entries.map(({ property }) => property).join(", "));
        }
        throw conditionField
          ? new UpdateConditionFailError(key as any, conditionField as string, condition)
          : new StoreNotFoundError(key as any, this.table);
      }
    });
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
    await this.writeAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const attr = String(collection);
      // The item is bound as a parameter: inlining it would break (and inject) on any quote, e.g. a file named l'été.png
      const args: any[] = [withStoredForm(() => JSON.stringify(item))];
      let q = `UPDATE ${this.table} SET data = ${this.dialect.setCollectionItem(attr, 1, index, this.updatedAt())} WHERE ${this.rowCondition(located, args)}`;
      q += this.getItemCondition(key, index, itemWriteConditionField, itemWriteCondition, args, {
        equals: (field, param) => this.dialect.collectionItemCondition(attr, index, field, param),
        text: path => this.dialect.jsonText([attr, String(index), ...path])
      });
      const res = await this.execute(q, args);
      if (res.rowCount === 0) {
        if (this.hasItemCondition(itemWriteConditionField, itemWriteCondition)) {
          throw new UpdateConditionFailError(key as any, String(itemWriteConditionField), itemWriteCondition);
        } else {
          throw new StoreNotFoundError(key as any, this.table);
        }
      }
    });
  }

  /** @override */
  async deleteItemFromCollection(
    primaryKey: any,
    collection: any,
    index: number,
    itemWriteConditionField?: any,
    itemWriteCondition?: any
  ): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const attr = String(collection);
      const args: any[] = [];
      let q = `UPDATE ${this.table} SET data = ${this.dialect.removeCollectionItem(attr, index, this.updatedAt())} WHERE ${this.rowCondition(located, args)}`;
      q += this.getItemCondition(key, index, itemWriteConditionField, itemWriteCondition, args, {
        equals: (field, param) => this.dialect.collectionItemCondition(attr, index, field, param),
        text: path => this.dialect.jsonText([attr, String(index), ...path])
      });
      const res = await this.execute(q, args);
      if (res.rowCount === 0) {
        if (this.hasItemCondition(itemWriteConditionField, itemWriteCondition)) {
          throw new UpdateConditionFailError(key as any, String(itemWriteConditionField), itemWriteCondition);
        } else {
          throw new StoreNotFoundError(key as any, this.table);
        }
      }
    });
  }

  /**
   * Duplicate and translate a WebdaQL expression into SQL JSON path expressions.
   * @param expression - the WebdaQL expression
   * @returns the translated expression
   */
  duplicateExpression(expression: WebdaQL.Expression): WebdaQL.Expression {
    if (expression instanceof WebdaQL.LogicalExpression && expression.children.length === 0) {
      // An empty AND / OR matches everything: emit an explicit SQL TRUE (not "( )")
      return new WebdaQL.BooleanExpression(true);
    }
    if (expression instanceof WebdaQL.BooleanExpression) {
      // TRUE / FALSE are valid SQL booleans
      return new WebdaQL.BooleanExpression(expression.value);
    }
    if (expression instanceof WebdaQL.AndExpression) {
      return new WebdaQL.AndExpression(expression.children.map(exp => this.duplicateExpression(exp)));
    } else if (expression instanceof WebdaQL.OrExpression) {
      return new WebdaQL.OrExpression(expression.children.map(exp => this.duplicateExpression(exp)));
    } else if (expression instanceof WebdaQL.ComparisonExpression) {
      if (expression.operator === "IN") {
        const attr = this.mapExpressionAttribute(expression.attribute);
        const json = this.mapJsonAttribute(expression.attribute);
        return new WebdaQL.OrExpression(
          (<string[]>expression.value).map(v => new SQLComparisonExpression("=", attr, v, this.dialect, json))
        );
      }
      // IS NULL / IS NOT NULL map natively: the text of a missing key and of a JSON null is NULL
      return new SQLComparisonExpression(
        expression.operator,
        this.mapExpressionAttribute(expression.attribute),
        expression.value,
        this.dialect,
        this.mapJsonAttribute(expression.attribute)
      );
    }
    return expression;
  }

  /**
   * Translate a filter to a SQL condition, its string values bound
   * @param filter - the WebdaQL filter
   * @param args - the statement parameters, the values are appended
   * @returns the condition
   */
  protected filterSQL(filter: WebdaQL.Expression, args: any[]): string {
    return bindValues(this.dialect, args, () => this.duplicateExpression(filter).toString());
  }

  /**
   * SQL table reference interpolated into queries; overridden by relational repositories to quote the identifier
   * @returns the table reference
   */
  protected tableRef(): string {
    return this.table;
  }

  /** @override — use SQL WHERE clause instead of in-memory scan */
  async query(queryStr: string | any): Promise<{ results: InstanceType<T>[]; continuationToken?: string }> {
    const WebdaQLMod = await import("@webda/ql");
    // A query object built or changed by code goes back through the grammar before any SQL is written
    const parsed = typeof queryStr === "string" ? WebdaQLMod.parse(queryStr) : WebdaQLMod.normalizeQuery(queryStr);
    // DELETE / UPDATE go to deleteMany / updateMany; a field list is not a projection here
    WebdaQLMod.assertFilterQuery(parsed);
    const args: any[] = [];
    let sql = this.filterSQL(parsed.filter, args);
    const classCondition = this.getClassCondition();
    if (classCondition) {
      sql = `(${sql}) AND ${classCondition}`;
    }
    const order = (parsed.orderBy ?? []).flatMap(c =>
      this.orderKeys(this.valueSortKeys(this.jsonPath(c.field)), c.direction)
    );
    const { offset, after, keys, next } = this.startOfPage((parsed as any).continuationToken, order.length > 0, [
      { column: "uuid", text: true }
    ]);
    if (after) {
      sql = `(${sql}) AND ${this.afterKey(after, args)}`;
    }
    // The key last: a page counts the rows before it, their order must be the same each time
    sql += ` ORDER BY ${[...order, ...keys].join(", ")}`;
    const limit = (parsed as any).limit ?? 1000;
    if (limit === 0) {
      return { results: [], continuationToken: undefined };
    }
    sql += ` LIMIT ${limit}`;
    if (offset) {
      sql += ` OFFSET ${offset}`;
    }
    const res = await this.executeRead(`SELECT * FROM ${this.tableRef()} WHERE ${sql}`, args);
    const results = res.rows.map(r => this.fromJSON(this.dialect.decode(r.data)));
    return {
      results,
      continuationToken:
        limit > results.length ? undefined : order.length ? next(limit) : keyToken([res.rows[res.rows.length - 1].uuid])
    };
  }

  /**
   * Where a page starts, and how its keys are sorted
   *
   * After an ORDER BY the keys only break ties: they are sorted by their bytes, which costs less. The tokens given
   * before that are plain numbers: their query goes on in the order it started with.
   * @param token - the continuation token
   * @param ordered - whether the query has an ORDER BY
   * @param columns - the key columns, and whether they hold a text
   * @returns the start, the sort expressions of the keys, and the token of the next page of an ordered query
   */
  protected startOfPage(
    token: string | undefined,
    ordered: boolean,
    columns: { column: string; text: boolean }[]
  ): PageStart & { keys: string[]; next: (limit: number) => string } {
    const binary = ordered && this.dialect.binaryText !== undefined && (!token || /^o\d/.test(token));
    const start = readPageToken(binary ? token?.substring(1) : token, ordered ? 0 : columns.length);
    return {
      ...start,
      keys: columns.map(({ column, text }) => (binary && text ? this.dialect.binaryText!(column) : column)),
      next: limit => `${binary ? "o" : ""}${start.offset + limit}`
    };
  }

  /**
   * Condition of the rows following a key: the engine seeks them in the index of the key, where it would read every row
   * before an `OFFSET`
   * @param key - the values of the key columns
   * @param args - the statement parameters, the values are appended
   * @returns the condition
   */
  protected afterKey(key: any[], args: any[]): string {
    const values = key.map(value => this.dialect.placeholder(args.push(value)));
    return `(${this.keyColumns().join(", ")}) > (${values.join(", ")})`;
  }

  /**
   * Sort keys of a JSON value, the same order in every store: nothing first, then the numbers by value, the texts in
   * code unit order, then any other value
   *
   * The text of a number sorts 10 before 9, and the collation of a database sorts texts its own way.
   * @param x - a JSON value expression, a JSON null folded into SQL NULL
   * @returns the sort expressions
   */
  protected valueSortKeys(x: string): string[] {
    const d = this.dialect;
    return [
      `CASE WHEN ${x} IS NULL THEN NULL WHEN ${d.isType(x, "number")} THEN 1 WHEN ${d.isType(x, "string")} THEN 2 ELSE 3 END`,
      `CASE WHEN ${d.isType(x, "number")} THEN ${d.asNumber(x)} END`,
      `(CASE WHEN ${d.isType(x, "string")} THEN ${d.asString(x)} END) ${d.binaryCollation}`,
      x
    ];
  }

  /**
   * Sort expressions in a direction, a NULL first when ascending and last when descending
   * @param keys - the sort expressions
   * @param direction - the direction
   * @returns the items of an ORDER BY
   */
  protected orderKeys(keys: string[], direction: "ASC" | "DESC"): string[] {
    return keys.map(key => `${key} ${direction} NULLS ${direction === "ASC" ? "FIRST" : "LAST"}`);
  }

  /**
   * JSON expression of a dotted path, JSON null folded into SQL NULL
   * @param path - validated dotted path
   * @returns the SQL expression
   */
  protected jsonPath(path: string): string {
    return this.dialect.jsonValueOrNull(this.checkPath(path.split(".")));
  }

  /**
   * Translate an aggregation to SQL
   *
   * The query is validated again here and paths are checked once more, so they are safe to interpolate.
   * Columns get positional names (`gN` per group path, `mN` / `nN` / `sN` per metric index), mapped back to
   * the aliases by decode: alias length or shared prefixes never meet an identifier length limit.
   * MIN / MAX select a numeric and a text candidate, merged by decode.
   * @param query - the aggregation
   * @param where - extra WHERE condition (class condition), undefined for none
   * @param args - the statement parameters, the values of the filter are appended
   * @returns the statement and the row decoder
   */
  buildAggregationSQL(
    query: AggregationQuery,
    where: string | undefined,
    args: any[]
  ): { sql: string; decode: (row: any) => any } {
    WebdaQL.validateAggregation(query);
    const metrics = Object.entries(query.metrics);
    const columns: string[] = [];
    const groupColumns: string[] = [];
    // Sort keys of each groupBy path / metric alias: type rank, then number, then text in code unit order, then jsonb
    const sortKeys: Record<string, string[]> = {};
    const d = this.dialect;
    const num = (x: string) => `CASE WHEN ${d.isType(x, "number")} THEN ${d.asNumber(x)} END`;
    const str = (x: string) => `(CASE WHEN ${d.isType(x, "string")} THEN ${d.asString(x)} END) ${d.binaryCollation}`;
    query.groupBy.forEach((path, i) => {
      const x = this.jsonPath(path);
      columns.push(`${x} AS "g${i}"`);
      groupColumns.push(String(i + 1));
      sortKeys[path] = this.valueSortKeys(x);
    });
    metrics.forEach(([alias, metric], i) => {
      const x = metric.field ? this.jsonPath(metric.field) : "";
      switch (metric.fn) {
        case "COUNT":
          columns.push(`${metric.field ? `COUNT(${x})` : "COUNT(*)"} AS "m${i}"`);
          break;
        case "COUNT_DISTINCT":
          columns.push(`COUNT(DISTINCT ${x}) AS "m${i}"`);
          break;
        case "SUM":
          columns.push(`COALESCE(SUM(${num(x)}), 0) AS "m${i}"`);
          break;
        case "AVG":
          columns.push(`AVG(${num(x)}) AS "m${i}"`);
          break;
        case "MIN":
        case "MAX": {
          const n = `${metric.fn}(${num(x)})`;
          const t = `${metric.fn}(${str(x)})`;
          columns.push(`${n} AS "n${i}"`, `${t} AS "s${i}"`);
          // The rank follows the type of the decoded value (number 1 < string 2), not the preference:
          // MIN prefers a number, MAX prefers a string. The other candidate only matters when it is the result.
          sortKeys[alias] =
            metric.fn === "MIN"
              ? [
                  `CASE WHEN ${n} IS NOT NULL THEN 1 WHEN ${t} IS NOT NULL THEN 2 END`,
                  n,
                  `CASE WHEN ${n} IS NULL THEN ${t} END`
                ]
              : [
                  `CASE WHEN ${t} IS NOT NULL THEN 2 WHEN ${n} IS NOT NULL THEN 1 END`,
                  `CASE WHEN ${t} IS NULL THEN ${n} END`,
                  t
                ];
          break;
        }
      }
      sortKeys[alias] ??= [`"m${i}"`];
    });
    const filter = this.filterSQL(query.filter, args);
    let sql = `SELECT ${columns.join(", ")} FROM ${this.tableRef()} WHERE ${where ? `${where} AND (${filter})` : filter}`;
    if (groupColumns.length) {
      sql += ` GROUP BY ${groupColumns.join(", ")}`;
    }
    const orders = (query.orderBy ?? []).flatMap(o => this.orderKeys(sortKeys[o.key], o.direction));
    if (!orders.length) {
      orders.push(...query.groupBy.flatMap(path => this.orderKeys(sortKeys[path], "ASC")));
    }
    if (orders.length) {
      sql += ` ORDER BY ${orders.join(", ")}`;
    }
    const limit = query.limit ?? (query.groupBy.length ? this.aggregationOptions.maxGroups + 1 : undefined);
    if (limit) {
      sql += ` LIMIT ${limit}`;
    }
    const decode = (row: any) => {
      const out: Record<string, unknown> = {};
      query.groupBy.forEach((path, i) => (out[path] = this.dialect.decode(row[`g${i}`]) ?? null));
      metrics.forEach(([alias, metric], i) => {
        if (metric.fn === "MIN" || metric.fn === "MAX") {
          const raw = row[`n${i}`];
          const n = raw === null || raw === undefined ? null : Number(raw);
          const t = row[`s${i}`] ?? null;
          out[alias] = metric.fn === "MIN" ? (n ?? t) : (t ?? n);
        } else {
          const v = row[`m${i}`];
          out[alias] = v === null || v === undefined ? null : Number(v);
        }
      });
      return out;
    };
    return { sql, decode };
  }

  /** @override GROUP BY over the data JSON column */
  protected async executeAggregation(query: AggregationQuery): Promise<AggregationResult<any>> {
    const args: any[] = [];
    const { sql, decode } = this.buildAggregationSQL(query, this.getClassCondition(), args);
    const res = await this.executeRead(sql, args);
    if (query.limit === undefined && res.rows.length > this.aggregationOptions.maxGroups) {
      const { AggregationError } = await import("@webda/ql");
      throw new AggregationError(
        "AGGREGATION_TOO_MANY_GROUPS",
        `Aggregation exceeds ${this.aggregationOptions.maxGroups} groups`
      );
    }
    return { rows: res.rows.map(decode), native: true };
  }

  /**
   * SQL condition selecting the rows of this model matching a filter: the filter and the class condition
   * @param filter - the WebdaQL filter
   * @param args - the statement parameters, the values are appended
   * @returns the condition
   */
  protected getFilterCondition(filter: WebdaQL.Expression, args: any[]): string {
    const where = `(${this.filterSQL(filter, args)})`;
    const classCondition = this.getClassCondition();
    return classCondition ? `${where} AND ${classCondition}` : where;
  }

  /**
   * Translate a count to SQL: one `COUNT(*)` over the filter, or over a sub-select stopped at max + 1 rows so a
   * capped count reads at most max + 1 rows
   * @param filter - the WebdaQL filter
   * @param max - stop after max rows, undefined for an exact count
   * @param args - the statement parameters, the values of the filter are appended
   * @returns the statement, its `n` column holds the count
   */
  buildCountSQL(filter: WebdaQL.Expression, max: number | undefined, args: any[]): string {
    const where = this.getFilterCondition(filter, args);
    if (max === undefined) {
      return `SELECT COUNT(*) AS n FROM ${this.tableRef()} WHERE ${where}`;
    }
    if (!Number.isSafeInteger(max) || max <= 0) {
      throw new Error(`Invalid count max: ${max}`);
    }
    return `SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${this.tableRef()} WHERE ${where} LIMIT ${max + 1}) s`;
  }

  /** @override COUNT(*) over the data JSON column */
  protected async executeCount(filter: WebdaQL.Expression, max?: number): Promise<CountResult> {
    const args: any[] = [];
    const res = await this.executeRead(this.buildCountSQL(filter, max, args), args);
    // PostgreSQL returns COUNT(*) as a bigint string
    const n = Number(res.rows[0]?.n ?? 0);
    return max !== undefined && n > max
      ? { value: max, relation: "gte", native: true }
      : { value: n, relation: "eq", native: true };
  }

  /**
   * SQL condition selecting the rows a statement targets: its WHERE, restricted to the first LIMIT rows when the
   * statement has a LIMIT (DELETE and UPDATE have none on every engine)
   * @param statement - the parsed statement
   * @param args - the statement parameters, the values are appended
   * @returns the condition
   */
  protected getStatementCondition(statement: WebdaQL.Query, args: any[]): string {
    const where = this.getFilterCondition(statement.filter, args);
    if (statement.limit === undefined) {
      return where;
    }
    if (!Number.isSafeInteger(statement.limit) || statement.limit < 0) {
      throw new Error(`Invalid LIMIT: ${statement.limit}`);
    }
    // The WHERE is kept on the outer statement: a row that stopped matching since the sub-select is left alone
    const columns = this.keyColumns();
    const keys = columns.length === 1 ? columns[0] : `(${columns.join(", ")})`;
    return `${where} AND ${keys} IN (SELECT ${columns.join(", ")} FROM ${this.tableRef()} WHERE ${where} LIMIT ${statement.limit})`;
  }

  /**
   * Delete in bulk with one `DELETE ... WHERE`: no per-object event (see `Repository.deleteMany`)
   * @override
   */
  async deleteMany(statement: string | WebdaQL.Query, params?: WebdaQL.QueryParameters): Promise<number> {
    const parsed = await this.parseStatement("DELETE", statement, params);
    const args: any[] = [];
    const condition = this.getStatementCondition(parsed, args);
    return (await this.execute(`DELETE FROM ${this.tableRef()} WHERE ${condition}`, args)).rowCount;
  }

  /**
   * Update in bulk with one `UPDATE ... SET data = <assignments> WHERE`: no per-object event (see
   * `Repository.updateMany`)
   *
   * SET paths and values are bound parameters (the statement went through the grammar, see `parseStatement`); the
   * parents of a dotted target are created when missing, an existing array parent is indexed.
   * @override
   */
  async updateMany(statement: string | WebdaQL.Query, params?: WebdaQL.QueryParameters): Promise<number> {
    const parsed = await this.parseStatement("UPDATE", statement, params);
    const values: any[] = [];
    const data = this.dialect.bulkAssign(this.tableRef(), parsed.assignments!, values);
    return (
      await this.execute(
        `UPDATE ${this.tableRef()} SET data = ${data} WHERE ${this.getStatementCondition(parsed, values)}`,
        values
      )
    ).rowCount;
  }

  /** @override — iterate via paginated SQL queries */
  async *iterate(queryStr: string): AsyncGenerator<InstanceType<T>, any, any> {
    const WebdaQLMod = await import("@webda/ql");
    const parsed: any = WebdaQLMod.parse(queryStr);
    WebdaQLMod.assertFilterQuery(parsed);
    if (!parsed.limit) {
      parsed.limit = 100;
    }
    do {
      const res = await this.query(parsed.toString?.() ?? queryStr);
      for (const item of res.results) {
        yield item;
      }
      parsed.continuationToken = res.continuationToken;
    } while (parsed.continuationToken);
  }

  /**
   * Delete all rows from the table (used in tests).
   */
  async __clean(): Promise<void> {
    await this.execute(`DELETE FROM ${this.table}`, []);
  }
}
