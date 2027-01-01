import type { ArrayElement } from "@webda/utils";
import type {
  AggregationQuery,
  AggregationResult,
  EvaluationBudget,
  Expression,
  Query as WebdaQLQuery,
  QueryParameters
} from "@webda/ql";
import type { CountResult } from "../aggregation.js";
import type { PK, WEBDA_PRIMARY_KEY, ModelClass } from "../storable.js";
import type { Helpers, JSONed, PropertyPaths, NumericPropertyPaths } from "../types.js";
import {
  deserialize,
  deserializeRaw,
  hasSerializer,
  serialize,
  serializeRaw,
  SerializerContext
} from "@webda/serialize";
import { AbstractRepository } from "./abstract.js";
import { Repository, WEBDA_TEST } from "./repository.js";
import { InvalidPageTokenError, keyToken, readPageToken } from "./pagetoken.js";
import { scanBudget, ScanLimitError } from "./scanbudget.js";
import { TypeIndexedMap } from "./typeindexedmap.js";

import {
  AlreadyExistsError,
  ModelNotFoundError,
  NotANumberError,
  ReservedKeyError,
  StoreNotFoundError,
  UpdateConditionFailError
} from "../errors.js";
import { withStoredAttributes } from "../protectedwrites.js";
import { applyPath, splitPatch } from "../paths.js";
import { assignAll, withStoredForm } from "../critical.js";
import { isReservedKey, SECOND_KEY } from "./secondkey.js";
export { TypeIndexedMap } from "./typeindexedmap.js";

/**
 * Parsed query structure expected from the WebdaQL parser.
 *
 * Includes pagination (limit, continuationToken), ordering, and a filter
 * with an `eval` function for in-memory evaluation.
 */
export type Query = {
  limit: number;
  type?: "SELECT" | "DELETE" | "UPDATE";
  fields?: string[];
  orderBy?: { field: string; direction: "ASC" | "DESC" }[];
  continuationToken?: string;
  filter: {
    eval: (item: any, budget?: EvaluationBudget) => boolean;
  };
};

/** Lazily-loaded WebdaQL module for query parsing */
let WebdaQL: any & {
  parse: (query: string) => Query;
} = null;

/**
 * Load the WebdaQL module the first time it is needed
 */
async function loadQL(): Promise<void> {
  WebdaQL ??= await import("@webda/ql");
}

/** Result of a simulated find operation, including whether filtering was applied. */
export type FindResult<T> = {
  results: T[];
  continuationToken?: string;
  filter: boolean;
};
/**
 * Whether a value holds a property itself, not through its prototype
 * @param holder - the value
 * @param key - the property name or array index
 * @returns true for an own property of an object or array
 */
function isOwn(holder: any, key: string | number): boolean {
  return holder !== null && typeof holder === "object" && Object.hasOwn(holder, key);
}

/**
 * Page size of a query without LIMIT, the one of every store
 */
const DEFAULT_PAGE_SIZE = 1000;

/**
 * Reading of the items of a storage within the {@link scanBudget} of a client query
 */
class StorageScan {
  /**
   * Budget of the client query, undefined for a query of the application
   */
  private readonly budget = scanBudget();
  /**
   * Items read by this scan
   */
  private read = 0;

  /**
   * Create a scan
   * @param sorted - every item is needed before the first one can be returned: there is no page to continue from
   */
  constructor(private readonly sorted: boolean) {}

  /**
   * Called before each item is read
   * @returns true when the scan must stop there; never before its first item
   * @throws ScanLimitError when a sorted scan is larger than the budget
   */
  stops(): boolean {
    const { budget } = this;
    if (!budget) return false;
    if (this.sorted) {
      if (this.read >= budget.limits.maxItems) {
        throw new ScanLimitError(`ORDER BY on more than ${budget.limits.maxItems} objects`);
      }
    } else if (this.read > 0 && budget.exhausted) {
      return true;
    }
    this.read++;
    // A sorted scan reads the same items whatever they match, once for every page: it takes nothing from the budget, or
    // the pages following the objects a caller cannot read would tell that there are some
    if (this.sorted) budget.noteSorted(this.read);
    else budget.take(1);
    return false;
  }
}

/**
 * Read and sort the results of a query once for the pages of a client query, each time without budget
 * @param repository - the repository
 * @param query - the parsed query
 * @param read - gives the sorted results
 * @returns the results
 */
function sortedOnce<R>(repository: object, query: Query, read: () => R): R {
  const budget = scanBudget();
  if (!budget) return read();
  const orderBy = query.orderBy!.map(o => `${o.field} ${o.direction}`).join(", ");
  return budget.once(repository, `${query.filter} ORDER BY ${orderBy}`, read);
}

/**
 * This is a simple in-memory repository implementation
 * It is used for testing purposes only
 */
export class MemoryRepository<
  T extends ModelClass,
  K extends Map<string, string> = Map<string, string>
> extends AbstractRepository<T> {
  /**
   * Storage
   */
  protected storage: K;

  /**
   * Create a new MemoryRepository instance
   * @param model - The model class constructor
   * @param pks - Primary key field names
   * @param separator - Composite key separator (default: "_")
   * @param map - Optional pre-existing Map to use as storage backend; a {@link TypeIndexedMap} lets queries skip
   *   the entries of other models without parsing them
   */
  constructor(model: T, pks: string[], separator?: string, map?: K) {
    super(model, pks, separator);
    this.storage = map || (new TypeIndexedMap() as unknown as K);
  }
  /**
   * {@link locate} without yielding, for the writes that read, check and write in one step
   * @param primaryKey - a primary key, or an object holding its fields
   * @param create - whether the object is about to be created
   * @returns the key in the storage
   */
  protected storageKey(primaryKey: any, create: boolean = false): string {
    const key: any = this.getPrimaryKey(primaryKey);
    const former = this.formerUID(key);
    if (former === undefined) {
      return key.toString();
    }
    const holds = (uid: string): boolean | undefined => {
      const row = this.readRow(uid);
      if (!row) {
        return this.heldByAnother(this.rowType(uid), key, create);
      }
      return this.isStoredKey(this.deserialize(row.raw), key);
    };
    return this.chooseStorageKey(key, former, holds(former), holds(key.toString()), create).toString();
  }

  /** @override */
  async get(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]> | string
  ): Promise<Helpers<InstanceType<T>>> {
    return this.getSync(primaryKey) as Helpers<InstanceType<T>>;
  }

  /**
   * Read a row of this model by its storage key
   * @param key - the storage key
   * @returns the stored string and its parsed form (undefined when it is not JSON), or undefined when nothing is
   *   stored or the row belongs to another model sharing the storage
   */
  protected readRow(key: string): { raw: string; parsed?: any } | undefined {
    const raw = this.storage.get(key);
    if (!raw) return undefined;
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Unreadable: kept so the error surfaces
      return { raw };
    }
    const type = parsed?.__type;
    return this.reachesRow(typeof type === "string" ? type : undefined) ? { raw, parsed } : undefined;
  }

  /**
   * Read the row of a key
   * @param primaryKey - key of the item
   * @returns the row, see {@link readRow}, and its storage key, undefined when there is none
   */
  protected findRow(primaryKey: any): { key: string; raw: string; parsed?: any } | undefined {
    try {
      const key = this.storageKey(primaryKey);
      const row = this.readRow(key);
      return row && { key, ...row };
    } catch (err) {
      // The two entries of the key hold other records
      if (err instanceof ModelNotFoundError) return undefined;
      throw err;
    }
  }

  /**
   * Synchronous read used by conditional writes to keep check-and-set atomic
   * @param primaryKey - key of the item
   * @returns the deserialized item
   */
  protected getSync(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]> | string
  ): InstanceType<T> {
    const key = this.storageKey(primaryKey);
    const row = this.readRow(key);
    if (!row) throw new ModelNotFoundError(key);
    return row.parsed === undefined ? this.deserialize(row.raw) : this.deserializeParsed(row.parsed, row.raw);
  }

  /**
   * Refuse to write a new record under a key already used, whatever the model of the record it holds, or reserved
   * @param item - the record
   * @returns the storage key
   */
  protected checkFree(item: InstanceType<T>): string {
    const primaryKey: any = this.getPrimaryKey(item);
    const key = this.storageKey(item, true);
    if (isReservedKey(key) && !primaryKey[SECOND_KEY]) {
      throw new ReservedKeyError();
    }
    if (this.storage.has(key)) {
      throw new AlreadyExistsError(key);
    }
    return key;
  }

  /** @override */
  async storedTypeAt(primaryKey: any): Promise<string | null | undefined> {
    return this.rowType(this.getPrimaryKey(primaryKey).toString());
  }

  /**
   * The type stored under a key, whatever the model of the row
   * @param key - the storage key
   * @returns the type, null for an untyped row, undefined when there is none
   */
  protected rowType(key: string): string | null | undefined {
    const raw = this.storage.get(key);
    if (!raw) return undefined;
    try {
      const type = JSON.parse(raw)?.__type;
      return typeof type === "string" ? type : null;
    } catch {
      return null;
    }
  }

  /** @override */
  async discardRow(primaryKey: any, type: string | null): Promise<void> {
    const key = this.getPrimaryKey(primaryKey).toString();
    // Compared and deleted without yielding
    let stored: any;
    try {
      stored = JSON.parse(this.storage.get(key) ?? "{}")?.__type;
    } catch {
      // Unreadable: untyped
    }
    if ((typeof stored === "string" ? stored : null) === type) {
      this.storage.delete(key);
    }
  }

  /**
   * Stored types of the loaded objects whose type tells no model: they are written back with it
   */
  private readonly undetermined = new WeakMap<object, { type?: string }>();

  /**
   * Serialize an object written over a stored one, see {@link writtenType}
   * @param item - the object to write
   * @param current - the object read, the same one when it was changed in place
   * @returns the serialized object
   */
  protected serializeOver(item: InstanceType<T>, current: InstanceType<T> = item): string {
    const serialized = this.serialize(item);
    const kept = this.undetermined.get(current);
    if (!kept) return serialized;
    const { __type, ...row } = JSON.parse(serialized);
    return JSON.stringify(kept.type === undefined ? row : { ...row, __type: kept.type });
  }

  /** @override */
  async create(data: Helpers<InstanceType<T>>, save: boolean = true): Promise<InstanceType<T>> {
    const item = this.buildItem(data);
    // The key is read from the built item: a primary key generated by the model
    // (e.g. UuidModel) must be the one used for storage
    const key = this.checkFree(item);
    if (save !== false) {
      this.storage.set(key, this.serialize(item));
    }
    return item;
  }

  /** @override */
  async update<K extends PropertyPaths<InstanceType<T>>>(
    data: Helpers<InstanceType<T>>,
    conditionField?: K | null,
    condition?: any
  ): Promise<void> {
    const item = this.getWritten(this.getPrimaryKey(data), conditionField, condition);
    // Plain data (ModelRef.update) keeps the stored class: a write through a parent repository never re-types a
    // subclass row. Only an instance of a class sets its own type.
    let next: InstanceType<T>;
    if (data instanceof this.model) {
      next = data as InstanceType<T>;
    } else {
      const fields = this.withoutType(data);
      next = new (item.constructor as any)(fields) as InstanceType<T>;
      if (typeof (next as any).load === "function") {
        (next as any).load(fields);
      } else {
        assignAll(next, fields);
      }
    }
    this.storage.set(this.storageKey(data), this.serializeOver(next, item));
  }

  /**
   * Verify an optimistic locking condition on an item
   * @param item - The item to check
   * @param conditionField - Field to validate
   * @param condition - Expected value
   * @throws UpdateConditionFailError if the condition does not match
   */
  protected checkCondition<K extends PropertyPaths<InstanceType<T>>>(
    item: InstanceType<T>,
    conditionField?: K | null,
    condition?: any
  ) {
    if (conditionField && !this.matchesCondition(item, conditionField as string | string[], condition)) {
      throw new UpdateConditionFailError(this.getUID(item), String(conditionField), condition);
    }
  }

  /**
   * Synchronous read of the object of a write, with its condition checked
   * @param primaryKey - key of the item
   * @param conditionField - Field to validate
   * @param condition - Expected value
   * @param check - false for the condition of a collection item, checked by the caller
   * @returns the deserialized item
   * @throws StoreNotFoundError when there is no object, UpdateConditionFailError when a condition was given
   */
  protected getWritten(primaryKey: any, conditionField?: any, condition?: any, check = true): InstanceType<T> {
    let item: InstanceType<T>;
    try {
      item = this.getSync(primaryKey);
    } catch (err) {
      if (!(err instanceof ModelNotFoundError)) throw err;
      throw conditionField
        ? new UpdateConditionFailError(err.key, String(conditionField), condition)
        : new StoreNotFoundError(err.key, (this.model as any)?.Metadata?.Identifier ?? this.model?.name);
    }
    if (check) this.checkCondition(item, conditionField, condition);
    return item;
  }
  /** @override */
  async patch<K extends PropertyPaths<InstanceType<T>>>(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]> | string,
    data: Partial<InstanceType<T>>,
    conditionField?: K | null,
    condition?: any
  ): Promise<void> {
    // Read, check and write without yielding so the condition acts as an atomic compare-and-set
    const item = this.getWritten(primaryKey, conditionField, condition);
    let key = this.storageKey(primaryKey);
    const before = this.getUID(item);
    const { attributes, paths } = splitPatch(data);
    item.load(this.withoutType(withStoredAttributes(item, attributes)));
    paths.forEach(([path, value]) => applyPath(item, path, value));
    if (this.getUID(item) !== before) {
      // Another key in the data writes another record: checked as a creation
      key = this.checkFree(item);
    }
    this.storage.set(key, this.serializeOver(item));
  }

  /**
   * Read, compare and write the stored JSON without yielding: the rest of the row is written back as it was
   * @override
   */
  async compareAndSet(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]> | string,
    path: (string | number)[],
    expected: string,
    value: string
  ): Promise<boolean | undefined> {
    if (this.get !== MemoryRepository.prototype.get) {
      // A store extending this repository keeps its data elsewhere
      return undefined;
    }
    const row = this.findRow(primaryKey);
    if (!row) {
      return false;
    }
    const raw = row.parsed ?? JSON.parse(row.raw);
    let holder: any = this.isPlainRow(raw) ? raw : raw.value;
    const last = path[path.length - 1];
    for (const segment of path.slice(0, -1)) {
      holder = isOwn(holder, segment) ? holder[segment] : undefined;
    }
    if (!isOwn(holder, last) || holder[last] !== expected) {
      return false;
    }
    holder[last] = value;
    this.storage.set(row.key, JSON.stringify(raw));
    return true;
  }

  /**
   * Serialize the object to a string
   *
   * This method is used to allow switching between different serialization methods
   *
   * The serialized payload is also stamped with a top-level `__type` field
   * carrying the concrete model identifier when available
   * (`item.constructor.Metadata?.Identifier`). This lets `query()` and external
   * storage backends filter results by class without re-instantiating every
   * item — important when a single underlying storage map is shared across a
   * model and its subclasses (the common case in production where each
   * registered model owns its own MemoryRepository pointing at the same Map).
   *
   * The stamp lives on the serializer envelope (sibling of `value` /
   * `$serializer`), not inside `value`. `deserialize()` re-surfaces it on the
   * reconstructed instance as a non-enumerable `__type` property so WebdaQL's
   * filter eval can read it without it ever leaking into `JSON.stringify` or
   * `Object.keys` output — keeping API responses and re-serialize cycles
   * byte-identical for the model's own fields.
   *
   * Models that don't carry Metadata (plain unit-test classes that don't go
   * through Application.setModelMetadata) simply skip the stamp; the resulting
   * payload is byte-identical to the previous implementation.
   *
   * @param item to serialize
   * @returns serialized object
   */
  serialize(item: InstanceType<T>): string {
    const typeIdentifier = this.declaredType(item) ?? (item as any)?.constructor?.Metadata?.Identifier;
    if (!typeIdentifier) {
      return withStoredForm(() => serialize(item));
    }
    const raw = withStoredForm(() => serializeRaw(item));
    // serializeRaw returns either { value, $serializer } for objects with
    // metadata, or just the raw value for primitives. Models always come back
    // in the former shape; stamp __type at the envelope level (sibling of
    // value/$serializer) so the deserializer never copies it onto the model.
    if (raw && typeof raw === "object" && raw.value !== undefined) {
      (raw as any).__type = typeIdentifier;
      // Set on the object by its caller
      delete (raw as any).value.__type;
    }
    return JSON.stringify(raw);
  }

  /**
   * Unserialize the object from a string
   *
   * Beyond restoring the concrete type via `@webda/serialize`'s
   * `$serializer.type` typeKey, this also surfaces the storage envelope's
   * `__type` stamp on the in-memory instance as a NON-ENUMERABLE property. The
   * non-enumerable bit keeps `__type` invisible to `JSON.stringify` and
   * `Object.keys` (so API responses and re-serialize cycles are byte-identical
   * for the model's own fields), while still being readable via direct
   * property access — which is exactly how WebdaQL's filter eval reads it
   * (`ComparisonExpression.getAttributeValue` walks `obj[name]`).
   *
   * Backward-compat: legacy rows written before the envelope-stamping was
   * introduced won't carry `__type`. In that case we backfill from the
   * repository's own `model.Metadata.Identifier` so they look like records of
   * the parent class — which is exactly what `query()`'s prepended class
   * filter expects (parent + descendants). Plain unit-test classes without
   * Metadata get no stamp at all; their repos opt out of class filtering on
   * the query side too (see `query`).
   *
   * @param item - the serialized string
   * @returns the deserialized model instance
   */
  deserialize(item: string): InstanceType<T> {
    let raw: any;
    try {
      raw = JSON.parse(item);
    } catch {
      // Not JSON: the serializer raises its own error
    }
    return this.deserializeParsed(raw, item);
  }

  /**
   * Deserialize a serializer envelope
   *
   * A row written under a model's former identifier (renamed, see `@WebdaAlias`) names a serializer that no longer
   * exists: it is deserialized with the serializer of the class its `__type` resolves to. A row of the model this one
   * replaces loads as this one.
   * @param item - the stored string
   * @param raw - the parsed envelope
   * @param stored - the stored `__type`
   * @returns the instance
   */
  protected deserializeEnvelope(item: string, raw: any, stored?: string): any {
    const serializerType = raw?.$serializer?.type;
    const resolver = this.typeResolver();
    const replaced =
      stored !== undefined && resolver.replacedModels(this.model).includes(resolver.resolveStoredType(stored)!);
    if (stored !== undefined && typeof serializerType === "string" && (replaced || !hasSerializer(serializerType))) {
      const clazz = this.findModelClass(stored);
      if (clazz && hasSerializer(clazz)) {
        return deserializeRaw({
          ...raw,
          $serializer: { ...raw.$serializer, type: SerializerContext.globalContext.getSerializer(clazz).type }
        });
      }
    }
    if (raw !== undefined) {
      return deserializeRaw(raw);
    }
    return deserialize(item);
  }

  /**
   * The `__type` to attach to a loaded instance: the current identifier of its class, the stored value when it is
   * unknown or ambiguous (never rewritten to a guess), the repository model identifier for an untyped row
   * @param instance - the loaded instance
   * @param stored - the stored `__type`
   * @returns the value to attach
   */
  protected currentTypeOf(instance: any, stored?: string): string | undefined {
    const modelIdentifier = (this.model as any)?.Metadata?.Identifier;
    if (stored === undefined) return modelIdentifier;
    if (!modelIdentifier) return stored;
    const resolver = this.typeResolver();
    if (!resolver.resolveStoredType(stored)) return stored;
    return resolver.getIdentifier(instance?.constructor) ?? instance?.constructor?.Metadata?.Identifier ?? stored;
  }

  /**
   * Whether a stored row is a plain JSON object without a serializer envelope
   *
   * Rows written by earlier versions (e.g. a v3 FileStore folder or MemoryStore persistence file) store the
   * object itself, its type in a top-level `__type`.
   * @param raw - the parsed row
   * @returns true for a plain object row
   */
  protected isPlainRow(raw: any): boolean {
    return (
      raw !== null &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      raw.$serializer === undefined &&
      typeof this.model === "function"
    );
  }

  /**
   * Find the class to hydrate a row typed `identifier` (a Webda 3 legacy form included): the resolved model when it
   * is the repository model or one of its transitive subclasses, the repository model for an ancestor type or an
   * unknown or ambiguous type
   * @param identifier - stored `__type`
   * @returns the class, `this.model` when it carries no Metadata, or undefined for an unrelated model
   */
  protected findModelClass(identifier: string): any {
    const root: any = this.model;
    if (!root?.Metadata?.Identifier) {
      return root;
    }
    const resolver = this.typeResolver();
    const resolved: any = resolver.resolveStoredType(identifier);
    // Unknown or ambiguous with an application resolver: loaded as the repository model, its stored type is kept;
    // the exact-only fallback (model unknown to the application) keeps refusing what it cannot resolve
    if (!resolved) return resolver.exactOnly && !resolver.isUndetermined(identifier) ? undefined : root;
    if (resolver.family(root).includes(resolved)) return resolved;
    // An ancestor-typed row (e.g. written before an application subclassed the model, or a Webda 3 `CoreModel` row)
    // is read as this model
    if (resolver.isTableRootAncestor(root, resolved)) return root;
    return undefined;
  }

  /**
   * Hydrate a plain JSON row as an instance of the repository model (or of the transitive subclass named by its
   * `__type`; an ancestor type hydrates as the repository model), the same way document stores hydrate their rows;
   * a row typed as an unrelated model is refused
   * @param raw - the parsed row
   * @returns the model instance
   */
  protected hydratePlainRow(raw: any): InstanceType<T> {
    const { __type, ...data } = raw;
    const clazz: any = typeof __type === "string" ? this.findModelClass(__type) : this.model;
    if (!clazz) {
      throw new Error(`Row of type '${__type}' does not belong to ${(this.model as any)?.Metadata?.Identifier}`);
    }
    const instance = new clazz(data);
    if (typeof instance.load === "function") {
      instance.load(data);
    } else {
      assignAll(instance, data);
    }
    return instance;
  }

  /**
   * Collect the WebdaQL class-filter identifier list — `this.model`'s
   * identifier and every transitive descendant.
   *
   * Returns `undefined` when the model carries no `Metadata` (plain unit-test
   * classes that didn't go through `Application.setModelMetadata`). In that
   * case `query()` skips the prepend and returns everything in storage,
   * preserving the pre-fix behavior for those bare classes.
   *
   * @returns the list of identifiers to match, or `undefined` when no Metadata
   */
  protected buildClassFilterIdentifiers(): string[] | undefined {
    const meta: any = (this.model as any)?.Metadata;
    if (!meta?.Identifier) return undefined;
    // Metadata.Subclasses lists direct subclasses only: the resolver walks them transitively
    return this.typeResolver().identifiersOf(this.model);
  }

  /**
   * Build the WebdaQL class-filter clause `__type IN ['A', 'B', ...]` covering
   * `this.model`'s identifier and every transitive descendant.
   *
   * Returns `undefined` when the model carries no `Metadata`.
   *
   * @returns the class-filter WebdaQL clause, or `undefined` when no Metadata
   */
  protected buildClassFilter(): string | undefined {
    const ids = this.buildClassFilterIdentifiers();
    if (!ids) return undefined;
    // Single-quote each id; escape embedded single quotes by doubling them.
    const literals = ids.map(id => `'${id.replace(/'/g, "''")}'`).join(", ");
    return `__type IN [${literals}]`;
  }

  /**
   * Add query support
   *
   * Class filtering: when several model classes share the same underlying
   * storage Map (e.g. a model and its subclasses each registering their own
   * repository pointing at the same `Map` via `MemoryStore.getRepository`),
   * results are restricted to instances of `this.model` and its transitive
   * descendants. The filter is applied as a real WebdaQL clause —
   * `__type IN ['Webda/Post', 'Webda/BlogPost', ...]` — prepended to the
   * caller's query via `WebdaQL.PrependCondition` (string path) or merged
   * directly into the AST (parsed-Query path used by `iterate`). Each stored
   * item carries its `__type` as a non-enumerable property courtesy of
   * `deserialize`, so the WebdaQL filter eval reads it directly without
   * leaking it to JSON serialization. There is no post-filter step.
   *
   * Models without `Metadata` (plain unit-test classes) opt out of the
   * prepend — `buildClassFilterIdentifiers` returns `undefined` and the query
   * runs as given. External storage backends that adopt the same `__type`
   * stamping convention can use `buildClassFilter` to produce the equivalent
   * server-side WHERE clause.
   *
   * @param query - the query string or parsed query
   * @param params - values for the `?` or `:name` placeholders of a query string
   * @returns the query results with optional continuation token
   */
  async query(
    query: string | Query,
    params?: QueryParameters
  ): Promise<{ results: InstanceType<T>[]; continuationToken?: string }> {
    await loadQL();
    if (typeof query === "string" && params !== undefined) {
      query = WebdaQL.bind(query, params);
    }
    const ids = this.buildClassFilterIdentifiers();
    let parsed: Query;

    if (typeof query === "string") {
      const merged = ids ? WebdaQL.PrependCondition(query, this.buildClassFilter()!) : query;
      parsed = WebdaQL.parse(merged);
      // DELETE / UPDATE go to deleteMany / updateMany; a field list is not a projection here
      WebdaQL.assertFilterQuery(parsed);
    } else {
      // A query object built or changed by code goes back through the grammar
      parsed = WebdaQL.normalizeQuery(query as any) as Query;
      WebdaQL.assertFilterQuery(parsed);
      if (ids) {
        // Merge the class filter directly into the AST so callers like
        // `iterate()` keep their per-page mutations on the parsed Query
        // (notably `continuationToken`) — re-stringifying via toString() loses
        // those because parse-tree-backed toString reflects the original
        // source, not later runtime mutations.
        const classClause = new WebdaQL.ComparisonExpression("IN", "__type", ids);
        const current: any = (parsed as any).filter;
        if (current instanceof WebdaQL.AndExpression) {
          // Avoid double-prepend across pages of `iterate()`.
          const already = current.children.some(
            (c: any) =>
              c instanceof WebdaQL.ComparisonExpression && c.operator === "IN" && c.attribute?.[0] === "__type"
          );
          if (!already) {
            current.children.unshift(classClause);
          }
        } else {
          (parsed as any).filter = new WebdaQL.AndExpression([classClause, current]);
        }
      }
    }

    if (
      this.get === MemoryRepository.prototype.get &&
      this.listKeysOfModel === MemoryRepository.prototype.listKeysOfModel
    ) {
      return this.findInStorage(parsed, ids);
    }
    return MemoryRepository.simulateFind(parsed, this.listKeysOfModel(ids), this);
  }

  /**
   * Deserialize an already-parsed JSON object into a model instance with its `__type` stamp
   * @param raw - parsed JSON object
   * @param item - original serialized string (fallback for non-plain rows)
   * @returns the deserialized model instance
   */
  protected deserializeParsed(raw: any, item: string): InstanceType<T> {
    let typeFromEnvelope: string | undefined;
    if (raw && typeof raw === "object" && typeof raw.__type === "string") {
      typeFromEnvelope = raw.__type;
    }
    const instance = (
      this.isPlainRow(raw) ? this.hydratePlainRow(raw) : this.deserializeEnvelope(item, raw, typeFromEnvelope)
    ) as InstanceType<T>;
    if (this.typeResolver().isUndetermined(typeFromEnvelope)) {
      this.undetermined.set(instance, { type: typeFromEnvelope });
    }
    const stamped = this.currentTypeOf(instance, typeFromEnvelope);
    if (stamped) {
      Object.defineProperty(instance, "__type", {
        value: stamped,
        enumerable: false,
        configurable: true,
        writable: true
      });
    }
    return instance;
  }

  /**
   * Synchronous single-pass scan over `this.storage`, avoiding per-item `await` and duplicate reads/parses
   * @param query - the parsed query
   * @param ids - class identifiers (model and subclasses), undefined to keep everything
   * @param all - return every match, unsorted, whatever the page
   * @returns the query results with optional continuation token
   */
  protected findInStorage(
    query: Query,
    ids?: string[],
    all: boolean = false
  ): { results: InstanceType<T>[]; continuationToken?: string } {
    if (query.orderBy?.length && !all) {
      const matches = sortedOnce(this, query, () =>
        MemoryRepository.sortMatches(this.findInStorage(query, ids, true).results, query, this)
      );
      return MemoryRepository.slicePage(matches, query);
    }
    const result: FindResult<InstanceType<T>> = {
      results: [],
      continuationToken: undefined,
      filter: true
    };
    // Duck-typed: the map may come from another copy of this module
    const index: TypeIndexedMap | undefined =
      typeof (this.storage as any).placeOf === "function" ? (this.storage as any) : undefined;
    const { offset, after } = readPageToken(all ? undefined : query.continuationToken, index ? 3 : 0);
    const limit = all ? Number.MAX_SAFE_INTEGER : query.limit || DEFAULT_PAGE_SIZE;
    const scan = new StorageScan(all);
    let count = 0;
    const budget = WebdaQL.evaluationBudget();

    const useTypeIndex = !ids || typeof (this.storage as any).keysOfTypes === "function";
    let keys: Iterable<string> = !ids
      ? this.storage.keys()
      : useTypeIndex
        ? (this.storage as unknown as TypeIndexedMap).keysOfTypes(type => this.belongsToModel(type))
        : this.storage.keys();
    if (after) {
      const following = index!.after([...keys], after);
      if (!following) throw new InvalidPageTokenError();
      keys = following;
    }
    let last: string;
    // Counting the entries would skip some once others are deleted
    const token = (entries: number) => (index ? keyToken(index.placeOf(last)) : entries.toString());

    for (const key of keys) {
      let obj: InstanceType<T>;
      if (useTypeIndex) {
        count++;
        if (offset >= count) {
          continue;
        }
        if (scan.stops()) {
          result.continuationToken = token(count - 1);
          return result;
        }
        last = key;
        // The storage key is read as stored: a key this model cannot parse must not fail the query of the others
        const raw = this.storage.get(key);
        if (raw === undefined) {
          throw new ModelNotFoundError(key);
        }
        obj = this.deserialize(raw);
      } else {
        const raw = this.storage.get(key);
        let parsedRaw: any;
        let isValidJson = false;
        if (typeof raw === "string") {
          try {
            parsedRaw = JSON.parse(raw);
            isValidJson = true;
          } catch {
            // Unreadable: kept so the error surfaces
          }
        }
        if (isValidJson) {
          const type = parsedRaw?.__type;
          if (!this.belongsToModel(typeof type === "string" ? type : undefined)) {
            continue;
          }
        }
        count++;
        if (offset >= count) {
          continue;
        }
        if (scan.stops()) {
          result.continuationToken = token(count - 1);
          return result;
        }
        last = key;
        if (raw === undefined) {
          throw new ModelNotFoundError(key);
        }
        obj = isValidJson ? this.deserializeParsed(parsedRaw, raw) : this.deserialize(raw);
      }

      if (obj && query.filter.eval(obj, budget)) {
        result.results.push(obj);
        if (result.results.length >= limit) {
          result.continuationToken = token(count);
          return result;
        }
      }
    }

    return result;
  }

  /**
   * Sort results by `query.orderBy`, then by key: a page counts the results before it, their order must be the same
   * each time
   * @param matches - the results, sorted in place
   * @param query - parsed query with orderBy
   * @param repository - gives the key of a result
   * @param ties - the order of the keys of the results with the same values: `ascending`, or in the `direction` of
   *   the last attribute, as a database sorting that way
   * @returns the results
   */
  private static sortMatches<T extends ModelClass>(
    matches: InstanceType<T>[],
    query: Query,
    repository: Repository<T>,
    ties: "ascending" | "direction" = "ascending"
  ): InstanceType<T>[] {
    const keyOf = (item: InstanceType<T>) => repository.getPrimaryKey(item as any).toString();
    const orderBys = query.orderBy!.map(o => ({
      path: o.field.split("."),
      invert: o.direction === "ASC" ? 1 : -1
    }));
    const tie = ties === "direction" ? orderBys[orderBys.length - 1].invert : 1;
    // A date is ordered as the text a JSON store keeps for it
    const valueOf = (item: InstanceType<T>, path: string[]) => {
      const value = WebdaQL.ComparisonExpression.getAttributeValue(item, path);
      return value instanceof Date ? value.toISOString() : value;
    };
    return matches.sort((a, b) => {
      for (const orderBy of orderBys) {
        const compared = WebdaQL.compareValues(valueOf(a, orderBy.path), valueOf(b, orderBy.path));
        if (compared) {
          return compared * orderBy.invert;
        }
      }
      return (keyOf(a) < keyOf(b) ? -1 : 1) * tie;
    });
  }

  /**
   * The page of an ordered query for a backend that cannot sort it: every match is read, sorted here as the stores
   * sort (see {@link MemoryRepository.sortMatches}), and the page is cut from them
   *
   * Its continuation tokens count the results before the page. For the query of a client, the matches are read once
   * for all its pages.
   * @param query - the parsed query, with its `orderBy`
   * @param readAll - reads every match, in any order; it refuses to read more than the scan budget allows
   * @param ties - the order of the keys of the results with the same values, the one of the database when it sorts
   *   the other queries in the `direction` of their last attribute
   * @returns the page, with the token of the next one
   */
  protected async sortedPage(
    query: Query,
    readAll: () => Promise<InstanceType<T>[]>,
    ties: "ascending" | "direction" = "ascending"
  ): Promise<{ results: InstanceType<T>[]; continuationToken?: string }> {
    const matches = await sortedOnce(this, query, async () => {
      const all = await readAll();
      scanBudget()?.noteSorted(all.length);
      return MemoryRepository.sortMatches(all, query, this, ties);
    });
    return MemoryRepository.slicePage(matches, query);
  }

  /**
   * The page of a query among all its sorted results
   * @param matches - the results
   * @param query - parsed query
   * @returns the page, with the token of the next one
   */
  private static slicePage<R>(matches: R[], query: Query): { results: R[]; continuationToken?: string } {
    const { offset } = readPageToken(query.continuationToken, 0);
    const limit = query.limit || DEFAULT_PAGE_SIZE;
    const results = matches.slice(offset, offset + limit);
    const more = matches.length > offset + limit || (query.limit && results.length >= limit);
    return { results, continuationToken: more ? (offset + limit).toString() : undefined };
  }

  /**
   * List the storage keys that may belong to this model
   *
   * A storage shared by several models holds foreign entries whose key shape can be invalid for this
   * repository: they are skipped from the stored `__type` before any parsing. Entries are kept when their stored
   * `__type` belongs to the model (legacy forms included). Untyped entries, and entries typed as a strict ancestor
   * of the table root, belong to the table root and its ancestors. Unreadable entries are kept so their error
   * surfaces.
   *
   * A {@link TypeIndexedMap} storage answers from its type index: only the keys of the model are visited. Any other
   * Map-like storage is scanned, parsing every entry.
   * @param ids - class identifiers (model and subclasses), undefined to keep everything
   * @returns the keys to evaluate
   */
  protected listKeysOfModel(ids?: string[]): string[] {
    if (!ids) return [...this.storage.keys()];
    // Duck-typed: the map may come from another copy of this module
    if (typeof (this.storage as any).keysOfTypes === "function") {
      // Legacy forms resolve to their model; untyped and ancestor-typed rows belong to the table root and ancestors
      return (this.storage as unknown as TypeIndexedMap).keysOfTypes(type => this.belongsToModel(type));
    }
    return [...this.storage.keys()].filter(key => {
      const raw = this.storage.get(key);
      if (typeof raw !== "string") return true;
      let type: unknown;
      try {
        type = JSON.parse(raw)?.__type;
      } catch {
        // Unreadable: kept so the error surfaces
        return true;
      }
      return this.belongsToModel(typeof type === "string" ? type : undefined);
    });
  }

  /**
   * Allow to simulate a find on a list of uuids
   * It is static to be reusable by other repository like FileRepository
   * @param query - the parsed query
   * @param uuids - the list of UIDs to search
   * @param repository - the repository to fetch objects from
   * @param all - return every match, unsorted, whatever the page
   * @returns the query results with optional continuation token
   */
  static async simulateFind<T extends ModelClass>(
    query: Query,
    uuids: any[],
    repository: Repository<T>,
    all: boolean = false
  ): Promise<{ results: InstanceType<T>[]; continuationToken?: string }> {
    if (query.orderBy?.length && !all) {
      const matches = await sortedOnce(repository, query, async () =>
        MemoryRepository.sortMatches(
          (await MemoryRepository.simulateFind(query, uuids, repository, true)).results,
          query,
          repository
        )
      );
      return MemoryRepository.slicePage(matches, query);
    }
    const result: FindResult<InstanceType<T>> = {
      results: [],
      continuationToken: undefined,
      filter: true
    };
    let count = 0;
    const limit = all ? Number.MAX_SAFE_INTEGER : query.limit || DEFAULT_PAGE_SIZE;
    const { offset } = readPageToken(all ? undefined : query.continuationToken, 0);
    const scan = new StorageScan(all);
    await loadQL();
    const budget = WebdaQL.evaluationBudget();
    // Need to transfert to Array
    for (const uuid of uuids) {
      count++;
      // Offset start
      if (offset >= count) {
        continue;
      }
      if (scan.stops()) {
        result.continuationToken = (count - 1).toString();
        return result;
      }
      const obj = (await repository.get(uuid as any)) as InstanceType<T>;
      if (obj && query.filter.eval(obj, budget)) {
        result.results.push(obj);
        if (result.results.length >= limit) {
          result.continuationToken = count.toString();
          return result;
        }
      }
    }

    return result;
  }

  /**
   * A plain MemoryRepository (MemoryStore, FileStore) aggregates its own local data: that is native.
   * Subclasses backed by a remote database (Firestore, Dynamo, ...) inherit the fallback instead.
   * @override
   */
  protected async executeAggregation(query: AggregationQuery): Promise<AggregationResult<any>> {
    if (Object.getPrototypeOf(this) !== MemoryRepository.prototype) {
      return super.executeAggregation(query);
    }
    return { rows: await this.aggregateInMemory(query), native: true };
  }

  /**
   * A plain MemoryRepository (MemoryStore, FileStore) counts its own local data: that is native.
   * Subclasses backed by a remote database (Firestore, Dynamo, ...) inherit the fallback instead.
   * @override
   */
  protected async executeCount(filter: Expression, max?: number): Promise<CountResult> {
    if (Object.getPrototypeOf(this) !== MemoryRepository.prototype) {
      return super.executeCount(filter, max);
    }
    return { ...(await this.countInMemory(filter, max)), native: true };
  }

  /**
   * Add iterator support
   * @param query - the query string
   * @param params - values for the `?` or `:name` placeholders
   */
  async *iterate(query: string, params?: QueryParameters): AsyncGenerator<InstanceType<T>, any, any> {
    await loadQL();
    if (params !== undefined) {
      query = WebdaQL.bind(query, params);
    }
    /* c8 ignore next */
    const q: Query = WebdaQL.parse(query); // Ensure it is valid
    WebdaQL.assertFilterQuery(q);
    if (!q.limit) {
      q.limit = 100; // Default pagination size
    }
    do {
      const res = await this.query(q);
      for (const i of res.results) {
        yield i as InstanceType<T>;
      }
      q.continuationToken = res.continuationToken;
    } while (q.continuationToken);
  }

  /**
   * Keys of the stored objects of this model matching a statement's WHERE, at most LIMIT
   *
   * Synchronous: the statement then runs without yielding, so no other write interleaves and an object is
   * never met twice.
   * @param statement - the parsed statement
   * @returns the storage keys and their objects
   */
  protected matchStorage(statement: WebdaQLQuery): { key: string; item: InstanceType<T> }[] {
    const matches: { key: string; item: InstanceType<T> }[] = [];
    if (statement.limit !== undefined && statement.limit <= 0) {
      return matches;
    }
    const budget = WebdaQL.evaluationBudget();
    for (const key of this.listKeysOfModel(this.buildClassFilterIdentifiers())) {
      const raw = this.storage.get(key);
      if (raw === undefined) continue;
      const item = this.deserialize(raw) as InstanceType<T>;
      if (statement.filter.eval(item, budget)) {
        matches.push({ key, item });
        if (statement.limit && matches.length >= statement.limit) {
          break;
        }
      }
    }
    return matches;
  }

  /**
   * Delete in bulk, directly in the storage map: no event (see {@link Repository.deleteMany})
   * @override
   */
  async deleteMany(statement: string | WebdaQLQuery, params?: QueryParameters): Promise<number> {
    const parsed = await this.parseStatement("DELETE", statement, params);
    await loadQL();
    const matches = this.matchStorage(parsed);
    for (const { key } of matches) {
      this.storage.delete(key);
    }
    return matches.length;
  }

  /**
   * Update in bulk, directly in the storage map: no event (see {@link Repository.updateMany})
   *
   * Matches are collected first, then rewritten without yielding: an object whose WHERE field changes is
   * updated once.
   * @override
   */
  async updateMany(statement: string | WebdaQLQuery, params?: QueryParameters): Promise<number> {
    const parsed = await this.parseStatement("UPDATE", statement, params);
    await loadQL();
    const matches = this.matchStorage(parsed);
    for (const { key, item } of matches) {
      this.storage.set(key, this.serializeOver(this.applyAssignments(item, parsed.assignments!)));
    }
    return matches.length;
  }

  /** @override */
  async delete<K extends PropertyPaths<InstanceType<T>>>(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]>,
    conditionField?: K | null,
    condition?: any
  ): Promise<void> {
    const key = this.storageKey(primaryKey);
    if (conditionField) {
      // Read, check and delete without yielding so the condition acts as an atomic compare-and-delete
      this.getWritten(primaryKey, conditionField, condition);
    }
    if (this.readRow(key)) {
      this.storage.delete(key);
    }
  }

  /** @override */
  async exists(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]> | string
  ): Promise<boolean> {
    return this.findRow(primaryKey) !== undefined;
  }

  /**
   * Resolve the parent object and last key of a dotted path, creating intermediate objects
   * @param item - root object
   * @param path - dotted path
   * @returns the holder and the last key
   */
  protected resolvePath(item: any, path: string): { holder: any; key: string } {
    const parts = path.split(".");
    for (const part of parts) {
      if (part === "__proto__" || part === "constructor" || part === "prototype") {
        throw new Error(`Invalid path segment '${part}' in '${path}'`);
      }
    }
    let holder = item;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      // Only ever descend into own properties, so the walk can never reach a prototype
      if (!Object.prototype.hasOwnProperty.call(holder, part) || holder[part] === null || holder[part] === undefined) {
        Object.defineProperty(holder, part, { value: {}, writable: true, enumerable: true, configurable: true });
      }
      holder = holder[part];
    }
    return { holder, key: parts[parts.length - 1] };
  }

  /**
   * Increment attributes atomically: the read-modify-write never yields, so concurrent calls all count
   * @override
   * @returns the new value of each incremented attribute, by path
   */
  async incrementAttributes<K extends PropertyPaths<InstanceType<T>>, L extends NumericPropertyPaths<InstanceType<T>>>(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]> | string,
    info: (L | { property: L; value?: number })[] | Record<L, number>,
    _conditionField?: K | null,
    _condition?: any
  ): Promise<void | Record<string, number>> {
    const item = this.getWritten(primaryKey, _conditionField, _condition);
    const entries: [string, number][] = Array.isArray(info)
      ? info.map(entry =>
          typeof entry === "string"
            ? ([entry, 1] as [string, number])
            : ([(entry as any).property, (entry as any).value ?? 1] as [string, number])
        )
      : Object.entries(info).map(([prop, value]) => [prop, value as number] as [string, number]);
    const updated: Record<string, number> = {};
    for (const [prop, inc] of entries) {
      const { holder, key } = this.resolvePath(item, prop);
      if (key === "__proto__" || key === "constructor" || key === "prototype" || holder === Object.prototype) {
        throw new Error(`Invalid path segment in '${prop}'`);
      }
      const current = Object.prototype.hasOwnProperty.call(holder, key) ? (holder[key] ?? 0) : 0;
      if (typeof current !== "number" || typeof inc !== "number") {
        throw new NotANumberError(prop);
      }
      Object.defineProperty(holder, key, {
        value: current + inc,
        writable: true,
        enumerable: true,
        configurable: true
      });
      updated[prop] = holder[key];
    }
    this.storage.set(this.storageKey(primaryKey), this.serializeOver(this.stampUpdate(item)));
    return updated;
  }

  /**
   * Verify a write condition on a collection item
   * @param item - The array to check
   * @param index - Index of the item in the array
   * @param itemWriteConditionField - Field name to check on the item
   * @param itemWriteCondition - Expected value for the field
   * @param primaryKey - key of the object holding the collection, for the error
   * @throws UpdateConditionFailError if the condition does not match
   */
  protected checkItemWriteCondition(
    item: any[],
    index: number | undefined,
    itemWriteConditionField: string,
    itemWriteCondition: any,
    primaryKey: any
  ): void {
    if (!this.matchesItemCondition(item, index, itemWriteConditionField, itemWriteCondition)) {
      throw new UpdateConditionFailError(this.getUID(primaryKey), String(itemWriteConditionField), itemWriteCondition);
    }
  }

  /** @override */
  async upsertItemToCollection<
    K extends Extract<PropertyPaths<InstanceType<T>, any[]>, keyof InstanceType<T>>,
    L extends keyof ArrayElement<InstanceType<T>[K]>
  >(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]>,
    collection: K,
    item: ArrayElement<InstanceType<T>[K]> | JSONed<ArrayElement<InstanceType<T>[K]>>,
    index?: number,
    itemWriteConditionField?: any,
    itemWriteCondition?: any
  ): Promise<void> {
    // Read, check and write without yielding so the condition acts as an atomic compare-and-set
    const obj = this.getWritten(
      primaryKey,
      this.hasItemCondition(itemWriteConditionField, itemWriteCondition) && (itemWriteConditionField ?? "item"),
      itemWriteCondition,
      false
    );
    (obj as any)[collection] ??= [];
    this.checkItemWriteCondition(
      obj[collection] as Array<any>,
      index as number,
      itemWriteConditionField,
      itemWriteCondition,
      primaryKey
    );
    const arr = (obj as any)[collection] as Array<any>;
    if (typeof index === "number") {
      arr[index] = item;
    } else {
      arr.push(item);
    }
    this.storage.set(this.storageKey(primaryKey), this.serializeOver(this.stampUpdate(obj)));
  }

  /** @override */
  async deleteItemFromCollection<
    K extends Extract<PropertyPaths<InstanceType<T>, any[]>, keyof InstanceType<T>>,
    L extends keyof ArrayElement<InstanceType<T>[K]>
  >(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]>,
    collection: K,
    index: number,
    itemWriteConditionField?: any,
    itemWriteCondition?: any
  ): Promise<void> {
    // Read, check and write without yielding so the condition acts as an atomic compare-and-set
    const obj = this.getWritten(
      primaryKey,
      this.hasItemCondition(itemWriteConditionField, itemWriteCondition) && (itemWriteConditionField ?? "item"),
      itemWriteCondition,
      false
    );
    const arr = (obj as any)[collection] as Array<any>;
    this.checkItemWriteCondition(
      obj[collection] as Array<any>,
      index as number,
      itemWriteConditionField,
      itemWriteCondition,
      primaryKey
    );
    if (Array.isArray(arr) && index >= 0 && index < arr.length) {
      arr.splice(index, 1);
      this.storage.set(this.storageKey(primaryKey), this.serializeOver(this.stampUpdate(obj)));
    }
  }

  /** @override */
  async removeAttribute<L extends PropertyPaths<InstanceType<T>>, K extends PropertyPaths<InstanceType<T>>>(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]>,
    attribute: K,
    conditionField?: L | null,
    condition?: any
  ): Promise<void> {
    // Read, check and write without yielding so the condition acts as an atomic compare-and-set
    const obj = this.getWritten(primaryKey, conditionField, condition);
    delete (obj as any)[attribute as string];
    this.storage.set(this.storageKey(primaryKey), this.serializeOver(this.stampUpdate(obj)));
  }

  /** Test utilities - clears all stored data */
  [WEBDA_TEST] = {
    clear: async () => {
      this.storage.clear();
    }
  };
}
