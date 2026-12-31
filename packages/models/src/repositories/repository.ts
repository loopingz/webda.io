import type { ArrayElement } from "@webda/utils";
import type {
  AggregationResult,
  CompletionField,
  Query as WebdaQLQuery,
  QueryParameters,
  WebdaQLStatement,
  WebdaQLString
} from "@webda/ql";
import type {
  AggregatedRow,
  AggregationOptions,
  AggregationSpec,
  CountOptions,
  CountResult,
  MetricSpec
} from "../aggregation.js";
import type { QueryMonitorOptions } from "./monitoring.js";
import type {
  PrimaryKey,
  PrimaryKeyType,
  SettablePrimaryKey,
  WEBDA_EVENTS,
  ModelClass,
  PrimaryKeyAttributes
} from "../storable.js";
import type { AnyPathPatch, Helpers, JSONed, NumericPropertyPaths, PropertyPaths, PropertyPathType } from "../types.js";
import type { ModelRefWithCreate } from "../relations.js";

/** Symbol key for test utilities on a repository (e.g. `clear()`). */
export const WEBDA_TEST = Symbol("webda_test");

/**
 * Most keys a repository reads with one request
 */
export const GET_MANY_SIZE = 100;

/**
 * Read objects one by one, for a store that cannot read several keys at once
 *
 * A few are read at the same time, and nothing more is read after one that fails.
 * @param keys - the keys
 * @param read - reads an object
 * @returns the objects in the order of the keys
 */
export async function readOneByOne<K, V>(keys: K[], read: (key: K) => Promise<V>): Promise<V[]> {
  const objects: V[] = [];
  for (let i = 0; i < keys.length; i += 10) {
    objects.push(...(await Promise.all(keys.slice(i, i + 10).map(read))));
  }
  return objects;
}

/**
 * Core repository interface - every repository must implement this
 *
 * Contains only the essential CRUD operations that work across
 * all storage backends (SQL, NoSQL, in-memory, etc.)
 */
export interface CoreRepository<T extends ModelClass = ModelClass> {
  /**
   * Get the root model class for this repository
   * @returns
   */
  getRootModel(): T;

  /**
   * In REST API, composite keys are represented as a string with the format "key1#key2#key3"
   * We need a way to convert this string to the object
   *
   * @param uid serialized primary key
   * @param forceObject if true, the result will be an object with the primary key fields
   */
  fromUID(uid: string, forceObject?: boolean): ModelRefWithCreate<InstanceType<T>>;

  /**
   * Parse the UID into the primary key
   * @param uid
   * @param forceObject
   */
  parseUID(uid: string, forceObject?: boolean): PrimaryKeyType<InstanceType<T>> | PrimaryKey<InstanceType<T>>;

  /**
   * Extract the primary key from the object
   * @param object to extract the primary key from
   * @param forceObject if true, the result will be an object with the primary key fields
   */
  getPrimaryKey<K>(
    object: any,
    forceObject?: boolean
  ): K extends false ? PrimaryKeyType<InstanceType<T>> : PrimaryKey<InstanceType<T>>;

  /**
   * Get the UID of the object
   * @param object to extract the primary key from
   */
  getUID(object: any): string;

  /**
   * List the records whose string key changed when the fields of composite keys were escaped
   *
   * The records need no migration. What was written from their former string form does: the names of their binaries,
   * the authentication of their sealed fields, an external index.
   * @returns each of these records, with its key, its UID and the UID it had
   */
  formerUIDs(): AsyncGenerator<{ key: PrimaryKey<InstanceType<T>>; uid: string; former: string }>;

  /**
   * The fields a query on the model can name, read from its schemas: what a query editor completes with
   * @returns the fields, none when the model has no schema
   */
  getCompletionFields(): CompletionField[];

  /**
   * The names an `UPDATE` statement can set on the model
   * @returns the field names, undefined when the model carries no field metadata (no validation then)
   */
  getAllowedFields(): string[] | undefined;

  /**
   * Remove the primary key from the object
   * @param object
   */
  excludePrimaryKey(object: any): any;

  /**
   * Refers to the object in the store
   * @param pk primary key
   */
  ref(pk: SettablePrimaryKey<InstanceType<T>>): ModelRefWithCreate<InstanceType<T>>;

  /**
   * Get data from the store
   * @param primaryKey
   * @returns
   */
  get(primaryKey: PrimaryKeyType<InstanceType<T>>): Promise<Helpers<InstanceType<T>>>;

  /**
   * Get several objects by primary key
   *
   * The stores that can read them with one request per group of keys ({@link GET_MANY_SIZE} at most), the others read
   * them one by one. Each key is answered as {@link get} would, with `undefined` where it would not find the object.
   * A key given twice is answered with two objects.
   * @param primaryKeys - the primary keys
   * @returns the objects in the order of the keys, undefined for the ones that do not exist
   */
  getMany(primaryKeys: PrimaryKeyType<InstanceType<T>>[]): Promise<(Helpers<InstanceType<T>> | undefined)[]>;

  /**
   * Create data in the store
   * @param data
   * @param save if false, create in-memory object without saving
   * @returns
   */
  create(data: Helpers<InstanceType<T>>, save?: boolean): Promise<InstanceType<T>>;

  /**
   * Delete data from the store
   * @param uid - Primary key or UID string
   * @param conditionField - Field to check for condition (optional)
   * @param condition - Value to check for condition (optional)
   * @returns
   */
  delete<K extends PropertyPaths<InstanceType<T>>>(
    uid: PrimaryKeyType<InstanceType<T>> | string,
    conditionField?: K | null,
    condition?: PropertyPathType<InstanceType<T>, K> | JSONed<PropertyPathType<InstanceType<T>, K>>
  ): Promise<void>;

  /**
   * Verify if the object exists
   * @param uid
   * @returns
   */
  exists(uid: PrimaryKeyType<InstanceType<T>> | string): Promise<boolean>;

  /**
   * Whether the repository computes an attribute on read instead of storing it: a relational store reads a
   * `ModelsMapped` from the table of the mapped model
   * @param attribute - an attribute of the model
   * @returns true when nothing has to keep the attribute up to date
   */
  computesAttribute?(attribute: string): boolean;

  /**
   * Query the store
   *
   * Takes a filter query (`a = 1 ORDER BY b LIMIT 10`): DELETE and UPDATE statements go to
   * {@link deleteMany} / {@link updateMany}, and SELECT field lists are refused (objects are returned whole).
   * @param query - the WebdaQL query, optionally with `?` or `:name` placeholders
   * @param params - values for the placeholders: an array for `?`, an object for `:name`
   * @returns
   */
  query(
    query: WebdaQLString<InstanceType<T>>,
    params?: QueryParameters
  ): Promise<{
    results: InstanceType<T>[];
    continuationToken?: string;
  }>;

  /**
   * Iterate over the store
   *
   * Takes a filter query (`a = 1 ORDER BY b LIMIT 10`): DELETE and UPDATE statements go to
   * {@link deleteMany} / {@link updateMany}, and SELECT field lists are refused (objects are returned whole).
   * @param query - the WebdaQL query, optionally with `?` or `:name` placeholders
   * @param params - values for the placeholders: an array for `?`, an object for `:name`
   * @returns
   */
  iterate(query: WebdaQLString<InstanceType<T>>, params?: QueryParameters): AsyncGenerator<InstanceType<T>>;

  /**
   * Aggregate the store
   *
   * ```ts
   * repo.aggregate({ filter: "done = FALSE", groupBy: ["status"], metrics: { n: { count: "*" } } });
   * ```
   * @param spec - filter, group by paths, metrics, ordering and limit
   * @param params - values for the placeholders of `spec.filter`
   * @returns the aggregated rows and whether the backend computed them natively
   */
  aggregate<
    const G extends readonly PropertyPaths<InstanceType<T>>[] = [],
    const M extends Record<string, MetricSpec<InstanceType<T>>> = Record<string, MetricSpec<InstanceType<T>>>
  >(
    spec: AggregationSpec<InstanceType<T>, G, M>,
    params?: QueryParameters
  ): Promise<AggregationResult<AggregatedRow<InstanceType<T>, G, M>>>;

  /**
   * Count the objects matching a filter
   *
   * ```ts
   * repo.count("status = 'open'", undefined, { max: 10000 }); // { value: 1234, relation: "eq", native: true }
   * ```
   * ORDER BY, LIMIT and OFFSET of the filter are ignored; DELETE, UPDATE and SELECT field lists are refused.
   * Backends without a native count scan the matching objects in memory, under the aggregation fallback policy.
   * Counts bypass the model permissions: see `countModelWithPermissions` in `@webda/core` for a client total.
   * @param filter - the WebdaQL filter, optionally with `?` or `:name` placeholders; empty counts everything
   * @param params - values for the placeholders: an array for `?`, an object for `:name`
   * @param options - `max` stops counting after max objects (relation "gte")
   * @returns the count, whether it is exact and whether the backend computed it natively
   * @throws AggregationError AGGREGATION_NOT_NATIVE when the backend has no native count and the policy is deny
   */
  count(
    filter?: WebdaQLString<InstanceType<T>>,
    params?: QueryParameters,
    options?: CountOptions
  ): Promise<CountResult>;

  /**
   * Configure the aggregation fallback policy, called by the owning store
   * @param options - options to override
   */
  configureAggregation(options: Partial<AggregationOptions>): void;

  /**
   * Configure the query monitoring policy, called by the owning store
   * @param options - options to override
   */
  configureMonitoring?(options: Partial<QueryMonitorOptions>): void;

  /**
   * Delete every object matching a `DELETE [WHERE ...] [LIMIT n]` statement, in bulk
   *
   * **Bulk operations bypass the model layer:** no per-object repository event (`Delete`/`Deleted`), no model
   * hook, no behaviour and no validation run, and no permission (`canAct`) is checked. Repositories are trusted
   * internal APIs: application code exposing a bulk statement to clients must check permissions itself.
   *
   * Without per-object events, the delete policies of the relations (`DeletePolicy`) do not apply either: nothing
   * cascades, `RESTRICT` does not refuse and `SET_NULL` leaves the links of the dependents in place.
   *
   * Stores use their native batch operation when they have one, otherwise the matching keys are collected first
   * (up to LIMIT) and deleted with the store's per-key primitive.
   *
   * @param statement - the DELETE statement, optionally with `?` or `:name` placeholders, or its parsed form
   * @param params - values for the placeholders: an array for `?`, an object for `:name`
   * @returns the number of objects deleted
   * @throws if the statement is not a DELETE
   */
  deleteMany(statement: WebdaQLStatement<InstanceType<T>> | WebdaQLQuery, params?: QueryParameters): Promise<number>;

  /**
   * Update every object matching an `UPDATE SET a = v, ... [WHERE ...] [LIMIT n]` statement, in bulk
   *
   * **Bulk operations bypass the model layer:** no per-object repository event (`Patch`/`Patched`/`Updated`),
   * no model hook, no behaviour and no validation run, and no permission (`canAct`) is checked. Repositories are
   * trusted internal APIs: application code exposing a bulk statement to clients must check permissions itself.
   *
   * SET targets may not be a primary key field nor a `@serverOnly` attribute, and must be fields of the model
   * when its metadata lists them. Dotted targets (`profile.verified`) set a nested value, creating the
   * intermediate objects. Each matching object is updated once, even when the SET changes a field of the WHERE.
   *
   * @param statement - the UPDATE statement, optionally with `?` or `:name` placeholders, or its parsed form
   * @param params - values for the placeholders: an array for `?`, an object for `:name`
   * @returns the number of objects updated
   * @throws if the statement is not an UPDATE, or a SET target is refused
   */
  updateMany(statement: WebdaQLStatement<InstanceType<T>> | WebdaQLQuery, params?: QueryParameters): Promise<number>;

  /**
   * Event listeners
   */
  on<K extends keyof InstanceType<T>[typeof WEBDA_EVENTS]>(
    event: K,
    listener: (data: InstanceType<T>[typeof WEBDA_EVENTS][K]) => void
  ): void;
  /**
   * Perform once
   */
  once<K extends keyof InstanceType<T>[typeof WEBDA_EVENTS]>(
    event: K,
    listener: (data: InstanceType<T>[typeof WEBDA_EVENTS][K]) => void
  ): void;
  /**
   * Perform off
   */
  off<K extends keyof InstanceType<T>[typeof WEBDA_EVENTS]>(
    event: K,
    listener: (data: InstanceType<T>[typeof WEBDA_EVENTS][K]) => void
  ): void;
  /**
   * Emit operation
   */
  emit<K extends keyof InstanceType<T>[typeof WEBDA_EVENTS]>(
    event: K,
    payload: InstanceType<T>[typeof WEBDA_EVENTS][K]
  ): Promise<void>;

  /**
   * [webda test]
   */
  [WEBDA_TEST]?: {
    clear(): Promise<void>;
  };
}

/**
 * Update operations with optimistic locking support
 *
 * Most repositories should implement this to support updates
 */
export interface Updatable<T extends ModelClass = ModelClass> {
  /**
   * Replace entire object (full update)
   * @param data - Complete object data including primary key
   * @param conditionField - Field to check for optimistic locking (null = no check)
   * @param condition - Expected value for condition field
   */
  update<K extends PropertyPaths<InstanceType<T>>>(
    data: Helpers<InstanceType<T>>,
    conditionField?: K | null,
    condition?: PropertyPathType<InstanceType<T>, K>
  ): Promise<void>;

  /**
   * Partially update object (only specified fields)
   *
   * A key of the data is an attribute, or a nested path whose keys are joined with dots (`"settings.theme"`). An
   * attribute is replaced by its value, never merged with it. A path writes the value it names and leaves what is
   * around it: the objects missing on the way are created. `undefined` removes the key. It means the same in every
   * store; one that cannot write a path reads the attribute and writes it whole. A path does not go through a list.
   * @param uid - Primary key of object to update
   * @param data - The values to write, by attribute or path
   * @param conditionField - Field to check for optimistic locking (null = no check), or a list of fields that must all
   *   hold their value
   * @param condition - Expected value for condition field, the list of them for a list of fields
   */
  patch<K extends PropertyPaths<InstanceType<T>>>(
    uid: PrimaryKeyType<InstanceType<T>> | string,
    data: Partial<Omit<InstanceType<T>, PrimaryKeyAttributes<InstanceType<T>>>> | AnyPathPatch,
    conditionField?: K | null,
    condition?: PropertyPathType<InstanceType<T>, K> | JSONed<PropertyPathType<InstanceType<T>, K>>
  ): Promise<void>;

  /**
   * Create or update object (insert if not exists, update if exists)
   */
  upsert(data: Helpers<InstanceType<T>>): Promise<InstanceType<T>>;
}

/**
 * Atomic operations for NoSQL databases
 *
 * Only implement this for storage backends that support atomic updates
 * (DynamoDB, MongoDB, Redis, etc.)
 *
 * SQL databases should NOT implement this - use transactions instead
 */
export interface AtomicOperations<T extends ModelClass = ModelClass> {
  /**
   * Atomically increment numeric field(s)
   * @param primaryKeyOrUid - Primary key of object to update
   * @param info - Fields to increment with optional values (default: 1)
   * @param conditionField - Field to check for condition
   * @param condition - Expected value for condition field
   */
  incrementAttributes<K extends PropertyPaths<InstanceType<T>>, L extends NumericPropertyPaths<InstanceType<T>>>(
    primaryKeyOrUid: PrimaryKeyType<InstanceType<T>> | string,
    info: ({ property: L; value?: number } | L)[] | Record<L, number>,
    conditionField?: K | null,
    condition?: PropertyPathType<InstanceType<T>, K> | JSONed<PropertyPathType<InstanceType<T>, K>>
  ): Promise<void | Record<string, number>>;

  /**
   * Atomically increment a single numeric field
   * @param primaryKeyOrUid - Primary key of object to update
   * @param info - Field to increment with optional value (default: 1)
   * @param conditionField - Field to check for condition
   * @param condition - Expected value for condition field
   */
  incrementAttribute<K extends PropertyPaths<InstanceType<T>>, L extends NumericPropertyPaths<InstanceType<T>>>(
    primaryKeyOrUid: PrimaryKeyType<InstanceType<T>> | string,
    info: { property: L; value?: number } | L,
    conditionField?: K | null,
    condition?: PropertyPathType<InstanceType<T>, K> | JSONed<PropertyPathType<InstanceType<T>, K>>
  ): Promise<void>;

  /**
   * Atomically set a single attribute value
   * @param primaryKeyOrUid - Primary key of object to update
   * @param attribute - Attribute name to set
   * @param value - New value for attribute
   * @param conditionField - Field to check for condition
   * @param condition - Expected value for condition field
   */
  setAttribute<K extends PropertyPaths<InstanceType<T>>, L extends PropertyPaths<InstanceType<T>>>(
    primaryKeyOrUid: PrimaryKeyType<InstanceType<T>> | string,
    attribute: K,
    value: PropertyPathType<InstanceType<T>, K>,
    conditionField?: L | null,
    condition?: PropertyPathType<InstanceType<T>, L> | JSONed<PropertyPathType<InstanceType<T>, L>>
  ): Promise<void>;

  /**
   * Atomically replace one string of a stored object, only if it still holds the expected one
   *
   * Nothing else of the object changes: no event is emitted and the `@updatedAt` attribute is left as it is. For a
   * rewrite that does not change what the object means, such as encrypting a value again with another key.
   * @param primaryKeyOrUid - Primary key of object to update
   * @param path - Path of the string in the object: attribute names and array indexes
   * @param expected - The string the object must hold
   * @param value - The string to store
   * @returns true when replaced, false when the object is gone or holds something else, undefined when the backend
   * cannot do it atomically for this path: nothing was written
   */
  compareAndSet?(
    primaryKeyOrUid: PrimaryKeyType<InstanceType<T>> | string,
    path: (string | number)[],
    expected: string,
    value: string
  ): Promise<boolean | undefined>;

  /**
   * Atomically remove an attribute
   * @param primaryKeyOrUid - Primary key of object to update
   * @param attribute - Attribute name to remove
   * @param conditionField - Field to check for condition
   * @param condition - Expected value for condition field
   */
  removeAttribute<L extends PropertyPaths<InstanceType<T>>, K extends PropertyPaths<InstanceType<T>>>(
    primaryKeyOrUid: PrimaryKeyType<InstanceType<T>> | string,
    attribute: K,
    conditionField?: L | null,
    condition?: PropertyPathType<InstanceType<T>, L> | JSONed<PropertyPathType<InstanceType<T>, L>>
  ): Promise<void>;
}

/**
 * Collection operations for nested arrays
 *
 * Only implement this for storage backends that support atomic array operations
 * (DynamoDB, MongoDB, etc.)
 */
export interface CollectionOperations<T extends ModelClass = ModelClass> {
  /**
   * Add or update item in a collection (array field)
   * @param primaryKeyOrUid - Primary key of object containing the collection
   * @param collection - Name of the array field
   * @param item - Item to add/update
   * @param index - Position to insert (undefined = append to end)
   * @param itemWriteConditionField - Field to check for condition on item
   * @param itemWriteCondition - Expected value for condition field on item
   */
  upsertItemToCollection<
    K extends Extract<PropertyPaths<InstanceType<T>, any[]>, keyof InstanceType<T>>,
    L extends keyof ArrayElement<InstanceType<T>[K]>
  >(
    primaryKeyOrUid: PrimaryKeyType<InstanceType<T>> | string,
    collection: K,
    item: ArrayElement<InstanceType<T>[K]> | JSONed<ArrayElement<InstanceType<T>[K]>>,
    index?: number,
    itemWriteConditionField?: ArrayElement<InstanceType<T>[K]> extends object ? L : never,
    itemWriteCondition?: ArrayElement<InstanceType<T>[K]> extends object
      ? ArrayElement<InstanceType<T>[K]>[L]
      : ArrayElement<InstanceType<T>[K]> | null
  ): Promise<void>;

  /**
   * Remove item from a collection by index
   * @param primaryKeyOrUid - Primary key of object containing the collection
   * @param collection - Name of the array field
   * @param index - Position of item to remove
   * @param itemWriteConditionField - Field to check for condition on item
   * @param itemWriteCondition - Expected value for condition field on item
   */
  deleteItemFromCollection<
    K extends Extract<PropertyPaths<InstanceType<T>, any[]>, keyof InstanceType<T>>,
    L extends keyof ArrayElement<InstanceType<T>[K]>
  >(
    primaryKeyOrUid: PrimaryKeyType<InstanceType<T>> | string,
    collection: K,
    index: number,
    itemWriteConditionField?: L,
    itemWriteCondition?: ArrayElement<InstanceType<T>[K]>[L]
  ): Promise<void>;
}

/**
 * Type guard to check if repository supports atomic operations
 * @param repo - the repository to check
 * @returns true if atomic operations are supported
 */
export function supportsAtomicOperations<T extends ModelClass>(
  repo: CoreRepository<T>
): repo is CoreRepository<T> & AtomicOperations<T> {
  return typeof (repo as any).incrementAttribute === "function";
}

/**
 * Type guard to check if repository supports collection operations
 * @param repo - the repository to check
 * @returns true if collection operations are supported
 */
export function supportsCollectionOperations<T extends ModelClass>(
  repo: CoreRepository<T>
): repo is CoreRepository<T> & CollectionOperations<T> {
  return typeof (repo as any).upsertItemToCollection === "function";
}

/**
 * Full-featured repository combining all capabilities (backward compatible)
 *
 * This is the main interface that most code will interact with.
 * It extends all specialized interfaces for backward compatibility.
 *
 * Note: All methods are inherited from:
 * - CoreRepository: Basic CRUD, query, and key management
 * - Updatable: Update, patch, and upsert operations
 * - AtomicOperations: Atomic increment, setAttribute, removeAttribute
 * - CollectionOperations: Array/collection manipulation
 */
export interface Repository<T extends ModelClass = ModelClass>
  extends CoreRepository<T>, Updatable<T>, AtomicOperations<T>, CollectionOperations<T> {
  // All methods are inherited from the extended interfaces
  // This empty interface body maintains backward compatibility while using the new segregated design
}
