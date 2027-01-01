import { PK, PrimaryKeyType, ModelClass, WEBDA_PRIMARY_KEY } from "../storable.js";
import type { JSONed, Helpers, PropertyPaths, NumericPropertyPaths, PropertyPathType } from "../types.js";
import { AbstractRepository, CREATE_ATTEMPTS } from "./abstract.js";
import { AlreadyExistsError, keyText, ReservedKeyError, UnknownStoredTypeError } from "../errors.js";
import { isAlreadyExists, isReservedKey } from "./secondkey.js";
import { ArrayElement } from "@webda/utils";
import type { Query as WebdaQLQuery, QueryParameters, AggregationResult } from "@webda/ql";
import type {
  AggregatedRow,
  AggregationOptions,
  AggregationSpec,
  CountOptions,
  CountResult,
  MetricSpec
} from "../aggregation.js";
import type { QueryMonitorOptions } from "./monitoring.js";
import { WEBDA_TEST } from "./repository.js";
import { getTimestamps } from "../timestamps.js";
import { hideCritical, revealCritical } from "../critical.js";
import { copiedPatches, protectedWrite, rememberProtected } from "../protectedwrites.js";
import { markLoaded } from "../tracking.js";

/**
 * Repository decorator that wraps another repository with event emission.
 *
 * Emits "before" events (Create, Update, Patch, Delete, PartialUpdate, Query)
 * before delegating to the underlying repository, then emits "after" events
 * (Created, Updated, Patched, Deleted, PartialUpdated, Queried) on success.
 *
 * @typeParam T - The ModelClass this repository manages
 */
export class EventRepository<T extends ModelClass = any> extends AbstractRepository<T> {
  /**
   * Create a new EventRepository instance
   * @param model - The model class constructor
   * @param pks - Array of primary key field names
   * @param repository - The underlying repository to delegate storage operations to
   * @param separator - Separator used when joining composite key fields (default: "_")
   */
  constructor(
    model: T,
    pks: string[],
    protected repository: AbstractRepository<T>,
    separator?: string
  ) {
    super(model, pks, separator);
    this.secondRepository = repository.secondKeyView?.();
  }

  /** An object of the model with its behaviors and no value, see {@link criticalHolder} */
  private holder?: object;

  /**
   * An object that tells which attributes of the model and of its behaviors are critical
   * @returns an object of the model, with its behaviors and no value
   */
  protected criticalHolder(): object {
    if (!this.holder) {
      this.holder = Object.create(this.model.prototype);
      (this.holder as any).__hydrateBehaviors?.({});
    }
    return this.holder!;
  }

  /**
   * Set the table root on the wrapped repository too: it filters the untyped rows
   * @param root - the model owning the untyped rows of the storage
   * @returns this
   */
  setTableRoot(root?: ModelClass): this {
    super.setTableRoot(root);
    this.repository.setTableRoot(root);
    return this;
  }

  /**
   * The wrapped repository addressing the second keys, undefined for a model without namespace
   */
  private secondRepository?: AbstractRepository<T>;

  /** @override */
  async storedTypeAt(primaryKey: any): Promise<string | null | undefined> {
    return this.repository.storedTypeAt(primaryKey);
  }

  /** @override */
  async rowOf(primaryKey: any): Promise<{ type: string | null; own: boolean } | undefined> {
    return this.repository.rowOf(primaryKey);
  }

  /**
   * Tell what is stored under the key, or the second key, of a record
   * @param repository - the wrapped repository, or its second key view
   * @param primaryKey - the key, or an object holding the key fields
   * @returns undefined for nothing, else whether it is a record of this model, the stored type, and the error of a
   *   type the application does not know
   */
  protected async rowAt(
    repository: AbstractRepository<T>,
    primaryKey: any
  ): Promise<{ record: boolean; type: string | null; unknown?: UnknownStoredTypeError } | undefined> {
    const row = await repository.rowOf(primaryKey);
    if (!row) {
      return undefined;
    }
    const { type, own } = row;
    // Only this version writes the second keys, always with their type: an untyped row is not a record there
    const record =
      own &&
      (repository === this.secondRepository ? repository.namesModel(type) : repository.reachesRow(type ?? undefined));
    return { record, type, unknown: record ? undefined : repository.unknownTypeError(type, primaryKey) };
  }

  /**
   * Find the repository holding a record: the wrapped one, or its second key view
   * @param primaryKey - the key, or an object holding the key fields
   * @returns the repository, undefined when the record does not exist
   * @throws UnknownStoredTypeError when a row of a type the application does not know may be the record
   */
  protected async findRecord(primaryKey: any): Promise<AbstractRepository<T> | undefined> {
    const first = await this.rowAt(this.repository, primaryKey);
    if (first?.record) {
      return this.repository;
    }
    const second = this.secondRepository && (await this.rowAt(this.secondRepository, primaryKey));
    if (second?.record) {
      return this.secondRepository;
    }
    const unknown = first?.unknown ?? second?.unknown;
    if (unknown) {
      throw unknown;
    }
    return undefined;
  }

  /**
   * Refuse a partial write of the stored type, which comes from the class of the object
   * @param attributes - the attributes written
   */
  private refuseType(...attributes: unknown[]): void {
    if (attributes.some(attribute => String(attribute) === "__type")) {
      throw new Error("The attribute '__type' is written by the store");
    }
  }

  /**
   * Look at the storage after an operation failed
   * @param err - the error of the operation
   * @param read - the read
   * @returns its result
   * @throws the error of the operation when the storage does not answer: a failed statement ends a transaction
   */
  private async lookAfter<R>(err: unknown, read: () => Promise<R>): Promise<R> {
    try {
      return await read();
    } catch (failure) {
      throw failure instanceof UnknownStoredTypeError ? failure : err;
    }
  }

  /**
   * Run an operation on an existing record, under its key, else under its second key (see `secondKeyView`)
   * @param primaryKey - the key, or an object holding the key fields
   * @param operation - the operation
   * @returns its result
   */
  protected async onRecord<R>(
    primaryKey: any,
    operation: (repository: AbstractRepository<T>) => Promise<R>
  ): Promise<R> {
    try {
      return await operation(this.repository);
    } catch (err) {
      const holder = await this.lookAfter(err, () => this.findRecord(primaryKey));
      // The record under the first key is the one that refused
      if (!holder || holder === this.repository) {
        throw err;
      }
      return operation(holder);
    }
  }

  /**
   * Create a record, under its second key when a record of another model holds the first one
   *
   * Only a record of this model, or one of a type the application does not know, stops it there: the row of another
   * model, or an untyped one, is replaced and reported.
   * @param item - the record
   * @param save - false to only build it
   * @returns the record
   */
  protected async createRecord(item: Helpers<InstanceType<T>>, save?: boolean): Promise<InstanceType<T>> {
    const second = this.secondRepository;
    const key = String(this.getPrimaryKey(item));
    if (isReservedKey(key) || isReservedKey(this.formerUID(this.getPrimaryKey(item)) ?? "")) {
      throw new ReservedKeyError();
    }
    if (save === false) {
      return this.repository.create(item, save);
    }
    for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt++) {
      const created = await this.tryCreate(item, key, second);
      if (created) {
        return created;
      }
    }
    throw new AlreadyExistsError(key);
  }

  /**
   * Create a record under its first or second key
   *
   * Two callers may choose different keys, when the record of another model comes or goes meanwhile. Each one looks at
   * the other key once its record is written, so the last one to write sees both and removes its own.
   * @param item - the record
   * @param key - its key
   * @param second - the repository of the second keys, undefined for a model without namespace
   * @returns the record, undefined when it was removed: to create again, as the other caller may do the same
   */
  protected async tryCreate(
    item: Helpers<InstanceType<T>>,
    key: string,
    second?: AbstractRepository<T>
  ): Promise<InstanceType<T> | undefined> {
    const planted = second && (await this.rowAt(second, item));
    if (planted?.record) {
      throw new AlreadyExistsError(key);
    }
    if (planted?.unknown) {
      throw planted.unknown;
    }
    let created: InstanceType<T> | undefined;
    try {
      created = await this.repository.create(item);
    } catch (err: any) {
      const holder = isAlreadyExists(err)
        ? await this.lookAfter(err, () => this.rowAt(this.repository, item))
        : undefined;
      if (holder?.unknown) {
        throw holder.unknown;
      }
      if (!second || !isAlreadyExists(err) || holder?.record) {
        throw err;
      }
    }
    if (created) {
      if (!second || !(await this.rowAt(second, item))?.record) {
        return created;
      }
      await this.repository.delete(item as any);
      return undefined;
    }
    if (planted) {
      const name = (this.model as any).Metadata.Identifier;
      this.monitorOptions.warn?.(
        `The key kept for the ${name} '${key}' held a row of type '${planted.type ?? "(untyped)"}': replaced by the ${name}`
      );
      await second!.discardRow(item, planted.type);
    }
    created = await second!.create(item);
    if (await this.repository.exists(item as any)) {
      await second!.delete(item as any);
      return undefined;
    }
    return created;
  }

  /**
   * Refuse a primary key that addresses no object
   *
   * An object stored before the keys were checked stays reachable under its key, whatever this key holds: the key a
   * creation would refuse is only refused when nothing is stored under it.
   * @param primaryKey - a key, or an object holding the key fields
   * @throws InvalidKeyError when the key is refused
   */
  protected async checkExistingKey(primaryKey: any): Promise<void> {
    this.checkKey(primaryKey, keyText);
    try {
      this.checkKey(primaryKey);
    } catch (err) {
      // A backend may fail on such a key
      if (!(await this.lookAfter(err, () => this.findRecord(primaryKey)))) {
        throw err;
      }
    }
  }

  /**
   * Increment numeric attributes with event emission
   * @override
   */
  async incrementAttributes<K extends PropertyPaths<InstanceType<T>>, L extends NumericPropertyPaths<InstanceType<T>>>(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]>,
    info: (L | { property: L; value?: number })[] | Record<L, number>,
    _conditionField?: K | null,
    _condition?: any
  ): Promise<void | Record<string, number>> {
    this.refuseType(...(Array.isArray(info) ? info.map((entry: any) => entry?.property ?? entry) : Object.keys(info)));
    await this.checkExistingKey(primaryKey);
    await this.emit("PartialUpdate", {
      object_id: primaryKey,
      partial_update: {
        increments: info
      }
    } as any);
    const updated = await this.onRecord(primaryKey, repository =>
      repository.incrementAttributes(primaryKey, info, _conditionField, _condition)
    );
    await this.emit("PartialUpdated", {
      object_id: primaryKey,
      partial_update: {
        increments: info
      }
    } as any);
    return updated;
  }

  /**
   * Query with event emission
   *
   * Parameters are bound here, so the events carry the bound query and the underlying
   * repository (often a store one) only ever receives a plain query.
   * @param query - the query to execute
   * @param params - values for the `?` or `:name` placeholders
   * @returns the query results with optional continuation token
   */
  async query(
    query: string,
    params?: QueryParameters
  ): Promise<{ results: InstanceType<T>[]; continuationToken?: string }> {
    if (params !== undefined) {
      query = (await import("@webda/ql")).bind(query, params);
    }
    await this.emit("Query", { query } as any);
    const res = await this.monitor(
      "query",
      query,
      () => this.repository.query(query),
      r => ({ count: r.results.length, paginated: !!r.continuationToken })
    );
    res.results.forEach(result => rememberProtected(markLoaded(result)));
    await this.emit("Queried", { ...res, query } as any);
    return res;
  }

  /**
   * Iterate through all objects
   * @param query - the query filter
   * @param params - values for the `?` or `:name` placeholders, bound before reaching the underlying repository
   * @returns an async generator of objects
   */
  async *iterate(query: string, params?: QueryParameters): AsyncGenerator<InstanceType<T>, any, any> {
    if (params !== undefined) {
      query = (await import("@webda/ql")).bind(query, params);
    }
    const model = (this.model as any).Metadata?.Identifier ?? this.model.name;
    const iterator = this.repository.iterate(query)[Symbol.asyncIterator]();
    let totalDuration = 0;
    let count = 0;
    let error: Error | undefined;
    let completed = false;

    try {
      while (true) {
        const start = performance.now();
        let step: IteratorResult<InstanceType<T>>;
        try {
          step = await iterator.next();
        } catch (err: any) {
          totalDuration += performance.now() - start;
          error = err;
          throw err;
        }
        totalDuration += performance.now() - start;
        if (step.done) {
          completed = true;
          break;
        }
        count++;
        yield rememberProtected(markLoaded(step.value));
      }
    } finally {
      if (!completed && iterator.return) {
        await iterator.return(undefined as any).catch(() => {});
      }
      this.safeOnQuery({
        operation: "iterate",
        model,
        query,
        duration: totalDuration,
        count,
        error
      });
    }
  }

  /**
   * Aggregate with event emission
   *
   * Parameters are bound here, so the events carry the bound filter and the underlying
   * repository receives a plain spec and keeps its native implementation.
   * @param spec - the aggregation spec
   * @param params - values for the placeholders of `spec.filter`
   * @returns the aggregated rows
   */
  async aggregate<
    const G extends readonly PropertyPaths<InstanceType<T>>[] = [],
    const M extends Record<string, MetricSpec<InstanceType<T>>> = Record<string, MetricSpec<InstanceType<T>>>
  >(
    spec: AggregationSpec<InstanceType<T>, G, M>,
    params?: QueryParameters
  ): Promise<AggregationResult<AggregatedRow<InstanceType<T>, G, M>>> {
    if (params !== undefined && spec.filter) {
      spec = { ...spec, filter: (await import("@webda/ql")).bind(spec.filter, params) as any };
    }
    await this.emit("Aggregate", { query: spec } as any);
    const queryStr = JSON.stringify(spec);
    const res = await this.monitor(
      "aggregate",
      queryStr,
      () => this.repository.aggregate(spec),
      r => r.rows.length
    );
    await this.emit("Aggregated", { query: spec, ...res } as any);
    return res;
  }

  /**
   * Count through the underlying repository, monitored as a "count" operation
   *
   * Parameters are bound here, so the monitor sees the bound filter and the underlying repository keeps its native
   * implementation. A count emits no repository event.
   * @param filter - the WebdaQL filter
   * @param params - values for the placeholders of the filter
   * @param options - `max` stops counting after max objects
   * @returns the count
   */
  async count(filter?: string, params?: QueryParameters, options?: CountOptions): Promise<CountResult> {
    if (params !== undefined && filter) {
      filter = (await import("@webda/ql")).bind(filter, params);
    }
    return this.monitor(
      "count",
      filter ?? "",
      () => this.repository.count(filter, undefined, options),
      r => r.value
    );
  }

  /**
   * Configure both this wrapper and the underlying repository
   * @override
   */
  configureAggregation(options: Partial<AggregationOptions>): void {
    super.configureAggregation(options);
    this.repository.configureAggregation(options);
  }

  /**
   * Configure monitoring on the event wrapper only (not on the inner repository)
   * @override
   */
  configureMonitoring(options: Partial<QueryMonitorOptions>): void {
    super.configureMonitoring(options);
  }

  /**
   * Delete in bulk through the underlying repository
   *
   * Bulk operations emit no per-object event: see {@link Repository.deleteMany}.
   * @param statement - the DELETE statement or its parsed form
   * @param params - values for the placeholders
   * @returns the number of objects deleted
   */
  async deleteMany(statement: string | WebdaQLQuery, params?: QueryParameters): Promise<number> {
    let bound = typeof statement === "string" ? statement : JSON.stringify(statement);
    if (typeof statement === "string" && params !== undefined) {
      bound = (await import("@webda/ql")).bind(statement, params);
    }
    return this.monitor(
      "deleteMany",
      bound,
      () => this.repository.deleteMany(statement, params),
      r => r
    );
  }

  /**
   * Update in bulk through the underlying repository
   *
   * Bulk operations emit no per-object event: see {@link Repository.updateMany}.
   * @param statement - the UPDATE statement or its parsed form
   * @param params - values for the placeholders
   * @returns the number of objects updated
   */
  async updateMany(statement: string | WebdaQLQuery, params?: QueryParameters): Promise<number> {
    let bound = typeof statement === "string" ? statement : JSON.stringify(statement);
    if (typeof statement === "string" && params !== undefined) {
      bound = (await import("@webda/ql")).bind(statement, params);
    }
    return this.monitor(
      "updateMany",
      bound,
      () => this.repository.updateMany(statement, params),
      r => r
    );
  }

  /**
   * Delete an item from a collection
   * @param uuid The UUID of the item
   * @param collection The collection to delete from
   * @param index The index of the item to delete
   * @param itemWriteConditionField The field to use for the write condition
   * @param itemWriteCondition The value to use for the write condition
   */
  async deleteItemFromCollection<
    K extends Extract<PropertyPaths<InstanceType<T>, any[]>, keyof InstanceType<T>>,
    L extends keyof ArrayElement<InstanceType<T>[K]>
  >(
    uuid: PrimaryKeyType<InstanceType<T>>,
    collection: K,
    index: number,
    itemWriteConditionField?: L,
    itemWriteCondition?: ArrayElement<InstanceType<T>[K]>[L]
  ): Promise<void> {
    this.refuseType(collection);
    await this.checkExistingKey(uuid);
    await this.emit("PartialUpdate", {
      object_id: uuid,
      partial_update: {
        delete_from_collection: {
          collection,
          index,
          itemWriteConditionField,
          itemWriteCondition
        }
      }
    } as any);
    await this.onRecord(uuid, repository =>
      repository.deleteItemFromCollection(uuid, collection, index, itemWriteConditionField, itemWriteCondition)
    );
    await this.emit("PartialUpdated", {
      object_id: uuid,
      partial_update: {
        delete_from_collection: {
          collection,
          index,
          itemWriteConditionField,
          itemWriteCondition
        }
      }
    } as any);
  }

  /**
   * Upsert item to collection with event emission
   * @override
   */
  async upsertItemToCollection<
    K extends Extract<PropertyPaths<InstanceType<T>, any[]>, keyof InstanceType<T>>,
    L extends keyof ArrayElement<InstanceType<T>[K]>
  >(
    uuid: PrimaryKeyType<InstanceType<T>>,
    collection: K,
    item: ArrayElement<InstanceType<T>[K]> | JSONed<ArrayElement<InstanceType<T>[K]>>,
    index?: number,
    itemWriteConditionField?: ArrayElement<InstanceType<T>[K]> extends object ? L : never,
    itemWriteCondition?: ArrayElement<InstanceType<T>[K]> extends object
      ? (object & ArrayElement<InstanceType<T>[K]>)[L]
      : ArrayElement<InstanceType<T>[K]>
  ): Promise<void> {
    this.refuseType(collection);
    await this.checkExistingKey(uuid);
    await this.emit("PartialUpdate", {
      object_id: uuid,
      partial_update: {
        upsert_in_collection: {
          collection,
          item,
          index,
          itemWriteConditionField,
          itemWriteCondition
        }
      }
    } as any);
    await this.onRecord(uuid, repository =>
      repository.upsertItemToCollection(uuid, collection, item, index, itemWriteConditionField, itemWriteCondition)
    );
    await this.emit("PartialUpdated", {
      object_id: uuid,
      partial_update: {
        upsert_in_collection: {
          collection,
          item,
          index,
          itemWriteConditionField,
          itemWriteCondition
        }
      }
    } as any);
  }
  /**
   * Remove attribute with event emission
   * @override
   */
  async removeAttribute<L extends PropertyPaths<InstanceType<T>>, K extends PropertyPaths<InstanceType<T>>>(
    uuid: PrimaryKeyType<InstanceType<T>>,
    attribute: K,
    conditionField?: L | null,
    condition?: PropertyPathType<InstanceType<T>, L> | JSONed<PropertyPathType<InstanceType<T>, L>>
  ): Promise<void> {
    this.refuseType(attribute);
    await this.checkExistingKey(uuid);
    await this.emit("PartialUpdate", {
      object_id: uuid,
      partial_update: {
        remove_attribute: {
          attribute,
          conditionField,
          condition
        }
      }
    } as any);
    await this.onRecord(uuid, repository => repository.removeAttribute(uuid, attribute, conditionField, condition));
    await this.emit("PartialUpdated", {
      object_id: uuid,
      partial_update: {
        remove_attribute: {
          attribute,
          conditionField,
          condition
        }
      }
    } as any);
  }
  /** @override */
  async get(primaryKey: PrimaryKeyType<InstanceType<T>>): Promise<Helpers<InstanceType<T>>> {
    await this.checkExistingKey(primaryKey);
    return rememberProtected(markLoaded(await this.onRecord(primaryKey, repository => repository.get(primaryKey))));
  }

  /** @override */
  async getMany(primaryKeys: PrimaryKeyType<InstanceType<T>>[]): Promise<(Helpers<InstanceType<T>> | undefined)[]> {
    return (await this.repository.getMany(primaryKeys)).map(object => rememberProtected(markLoaded(object)));
  }

  /**
   * Create with event emission (emits Create before and Created after)
   * @override
   */
  async create(data: Helpers<InstanceType<T>>, save?: boolean): Promise<InstanceType<T>> {
    // Build the instance once so a generated primary key is shared by the events
    // and the underlying repository
    const item = this.buildItem(data);
    // The dates of the model: a creation date given by the caller (an import) is kept
    const { createdAt } = getTimestamps(this.model);
    const now = new Date();
    if (createdAt) {
      (item as any)[createdAt] ??= now;
    }
    this.stampUpdate(item, now);
    const object_id = this.getPrimaryKey(item);
    this.checkKey(item);
    await this.emit("Create", { object_id, object: item } as any);
    const { written } = protectedWrite(item, true);
    const res = await this.createRecord(item as Helpers<InstanceType<T>>, save);
    if (save !== false) written(res);
    await this.emit("Created", { object_id, object: res } as any);
    return res;
  }
  /**
   * Patch with event emission (emits Patch before and Patched after)
   *
   * `Patch` carries the patch data as `object`. `Patched` carries the patched object,
   * read back once the patch is applied, as `object` and the patch data as `patch`.
   * The read is skipped when nothing listens to `Patched`.
   * @override
   */
  async patch<K extends PropertyPaths<InstanceType<T>>>(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]>,
    data: Partial<InstanceType<T>>,
    _conditionField?: K | null,
    _condition?: any
  ): Promise<void> {
    await this.checkExistingKey(primaryKey);
    const given = data;
    if (this.updatedAtAttribute()) {
      // A plain patch is copied, to leave the one of the caller as given. A model (`upsert` patches with the
      // object itself) is set in place: a copy would lose what its accessors hold
      const plain = [Object.prototype, null].includes(Object.getPrototypeOf(data));
      const copy = plain ? { ...data } : data;
      if (plain) copiedPatches.set(data, copy);
      data = this.stampUpdate(copy);
    }
    // What a listener is given shows no critical value, and what it changes in it is written
    const shown = hideCritical(data, this.criticalHolder());
    await this.emit("Patch", { object_id: primaryKey, object: shown ?? data } as any);
    if (shown) {
      data = revealCritical(shown);
      copiedPatches.set(given, data);
    }
    // The object itself, saved: a patch with other data writes all of them
    const whole =
      (data?.constructor as any)?.WriteProtectedAttributes?.length &&
      this.getUID(data) === this.getUID(primaryKey as any);
    const { data: patch, written } = whole ? protectedWrite(data) : { data, written: () => {} };
    await this.onRecord(primaryKey, repository => repository.patch(primaryKey, patch, _conditionField, _condition));
    written();
    if (!this.events.get("Patched")?.size) {
      return;
    }
    const object = rememberProtected(
      markLoaded(await this.onRecord(primaryKey, repository => repository.get(primaryKey)))
    );
    await this.emit("Patched", { object_id: primaryKey, object, patch: shown ?? data } as any);
  }
  /**
   * Update with event emission (emits Update before and Updated after)
   * @override
   */
  async update<K extends PropertyPaths<InstanceType<T>>>(
    data: Helpers<InstanceType<T>>,
    conditionField?: K | null,
    condition?: PropertyPathType<InstanceType<T>, K>
  ): Promise<void> {
    await this.checkExistingKey(data);
    this.stampUpdate(data);
    await this.emit("Update", { object_id: this.getPrimaryKey(data), object: data } as any);
    const { written } = protectedWrite(data, true);
    await this.onRecord(data, repository => repository.update(data, conditionField, condition));
    written();
    await this.emit("Updated", { object_id: this.getPrimaryKey(data), object: data } as any);
  }
  /**
   * Delete with event emission (emits Delete before and Deleted after)
   * @override
   */
  async delete<K extends PropertyPaths<InstanceType<T>>>(
    uuid: PrimaryKeyType<InstanceType<T>>,
    conditionField?: K | null,
    condition?: PropertyPathType<InstanceType<T>, K> | JSONed<PropertyPathType<InstanceType<T>, K>>
  ): Promise<void> {
    await this.checkExistingKey(uuid);
    await this.emit("Delete", { object_id: uuid } as any);
    // Deleting a missing record may succeed: the record is looked for first
    const holder = (await this.findRecord(uuid)) ?? this.repository;
    await holder.delete(uuid, conditionField, condition);
    // Both exist when an earlier version, which knows the first key only, wrote it again
    if (
      holder === this.repository &&
      this.secondRepository &&
      (await this.rowAt(this.secondRepository, uuid))?.record
    ) {
      await this.secondRepository.delete(uuid);
    }
    await this.emit("Deleted", { object_id: uuid } as any);
  }
  /**
   * No event: what the object means does not change
   * @override
   */
  async compareAndSet(
    primaryKey: PrimaryKeyType<InstanceType<T>> | string,
    path: (string | number)[],
    expected: string,
    value: string
  ): Promise<boolean | undefined> {
    this.refuseType(path[0]);
    await this.checkExistingKey(primaryKey);
    const set = await this.repository.compareAndSet?.(primaryKey, path, expected, value);
    const holder = set === false ? await this.findRecord(primaryKey) : undefined;
    return !holder || holder === this.repository ? set : holder.compareAndSet!(primaryKey, path, expected, value);
  }

  /** @override */
  computesAttribute(attribute: string): boolean {
    return this.repository.computesAttribute(attribute);
  }

  /** @override */
  async exists(uuid: PrimaryKeyType<InstanceType<T>>): Promise<boolean> {
    await this.checkExistingKey(uuid);
    return (await this.findRecord(uuid)) !== undefined;
  }

  /** Test utilities - clears events and delegates to underlying repository */
  [WEBDA_TEST]: {
    clear: (excludeListeners?: boolean) => Promise<void>;
  } = {
    clear: async excludeListeners => {
      if (!excludeListeners) {
        this.events.clear();
      }
      (this.repository as unknown as { [WEBDA_TEST]: { clear(): void } })[WEBDA_TEST].clear();
    }
  };
}
