import type { PK, PrimaryKey, PrimaryKeyType, ModelClass } from "../storable.js";
import type { Helpers, JSONed, NumericPropertyPaths, PropertyPaths, PropertyPathType } from "../types.js";
import { WEBDA_PRIMARY_KEY, WEBDA_EVENTS, WEBDA_LEGACY_UID } from "../storable.js";
import { AlreadyExistsError, ModelNotFoundError } from "../errors.js";
import { forUpdate, markLoaded } from "../tracking.js";
import { ModelRefWithCreate } from "../relations.js";
import { GET_MANY_SIZE, readOneByOne, Repository } from "./repository.js";
import type { ArrayElement } from "@webda/utils";
import { decodePrimaryKey, encodePrimaryKey } from "@webda/utils";
import {
  type AggregationQuery,
  type AggregationResult,
  type Assignment,
  type CompletionField,
  type Expression,
  fieldsFromSchema,
  type Query as WebdaQLQuery,
  type QueryParameters
} from "@webda/ql";
import type {
  AggregatedRow,
  AggregationOptions,
  AggregationSpec,
  CountOptions,
  CountResult,
  MetricSpec
} from "../aggregation.js";
import { ModelTypeResolver, useTypeResolver, WEBDA3_ROOT_IDENTIFIER } from "../types-resolver.js";
import { isAlreadyExists, SECOND_KEY, secondKey, secondKeyPrefix } from "./secondkey.js";
import { isServerOnlyPath, serverOnlySchemas } from "../visibility.js";
import { assignAll, spreadAll, withStoredForm } from "../critical.js";
import { getTimestamps } from "../timestamps.js";
import { assertKeyLength, assertKeyValue, UnknownStoredTypeError } from "../errors.js";
import { scanBudget } from "./scanbudget.js";
import type { QueryExecutionInfo, QueryMonitorOptions, QueryOperation } from "./monitoring.js";

/**
 * Set by `locate()` on a key that has two possible storage entries: the record found, if any
 */
const LOCATED = Symbol("Located record");

/**
 * Number of times an upsert chooses between a creation and a patch, when concurrent writes of its key refuse the one
 * it chose
 */
export const UPSERT_ATTEMPTS = 5;

/**
 * Attempts to store a record once when it is created by several callers at the same time
 */
export const CREATE_ATTEMPTS = 5;

/**
 * Base repository implementation providing shared logic for key management,
 * event handling, and default method implementations.
 *
 * Concrete repositories (MemoryRepository, etc.) extend this class and
 * implement the abstract storage methods.
 *
 * @typeParam T - The ModelClass this repository manages
 */
export abstract class AbstractRepository<T extends ModelClass> implements Repository<T> {
  /** Registered event listeners keyed by event name */
  protected events: Map<keyof InstanceType<T>[typeof WEBDA_EVENTS], Set<(data: any) => void>> = new Map();

  /** Aggregation fallback policy, set by the owning store through configureAggregation */
  protected aggregationOptions: AggregationOptions = { fallback: "warn", maxGroups: 10000 };
  /** Query monitoring options, set by the owning store through configureMonitoring */
  protected monitorOptions: QueryMonitorOptions = {};
  /** Fallback shapes already warned about */
  protected warnedAggregations: Set<string> = new Set();
  /**
   * Model owning the untyped rows of the storage (the first model of the store), undefined when not known
   */
  protected tableRoot?: ModelClass;
  /**
   * Resolver of the stored types, rebuilt when the installed one changes
   */
  private resolverCache?: { installed: ModelTypeResolver | undefined; resolver: ModelTypeResolver };

  /**
   * Create a new AbstractRepository instance
   * @param model - The model class constructor
   * @param pks - Array of primary key field names
   * @param separator - Separator used when joining composite key fields into a string (default: "_")
   */
  constructor(
    protected model: T,
    protected pks: string[],
    protected separator: string = "_"
  ) {
    if (pks.length > 1 && /[%0-9]/.test(separator)) {
      throw new Error(
        `Invalid primary key separator '${separator}' of ${model?.name}: '%' and digits write the characters escaped in a key`
      );
    }
  }
  /**
   * The attribute of the model tagged `@updatedAt`, which every write sets
   *
   * A store sets it in its partial updates (`incrementAttributes`, `upsertItemToCollection`,
   * `deleteItemFromCollection`, `removeAttribute`), in the same write. The `EventRepository` sets it on
   * `create`, `update` and `patch`, and `updateMany` adds it to the statement.
   * @returns the attribute, undefined when the model tags none
   */
  protected updatedAtAttribute(): string | undefined {
    return getTimestamps(this.model).updatedAt;
  }

  /**
   * A date as the store keeps it in a stored object, for the `@updatedAt` a bulk update adds to its statement
   * @param date - the date
   * @returns its ISO string: a store keeping native dates overrides it
   */
  protected storedDate(date: Date): unknown {
    return date.toISOString();
  }

  /**
   * Set the `@updatedAt` attribute of an object about to be written, when the model tags one
   * @param object - the object, changed in place
   * @param date - the date of the write
   * @returns the object
   */
  protected stampUpdate<O>(object: O, date: Date = new Date()): O {
    const attribute = this.updatedAtAttribute();
    if (attribute) {
      (object as any)[attribute] = date;
    }
    return object;
  }

  /** @override */
  getRootModel(): T {
    return this.model;
  }

  /**
   * Set the model owning the untyped rows of the storage
   * @param root - the first model of the store, undefined when not known
   * @returns this
   */
  setTableRoot(root?: ModelClass): this {
    this.tableRoot = root;
    return this;
  }

  /**
   * Get the model owning the untyped rows of the storage
   * @returns the model owning the untyped rows of the storage
   */
  getTableRoot(): ModelClass | undefined {
    return this.tableRoot;
  }

  /**
   * Resolver of the stored `__type`: the installed application one when it knows the model, else the model's own
   * hierarchy with exact identifiers only
   * @returns the resolver
   */
  protected typeResolver(): ModelTypeResolver {
    const installed = useTypeResolver();
    if (!this.resolverCache || this.resolverCache.installed !== installed) {
      this.resolverCache = {
        installed,
        resolver: installed?.knows(this.model) ? installed : ModelTypeResolver.forHierarchy(this.model)
      };
    }
    return this.resolverCache.resolver;
  }

  /**
   * Every stored `__type` value of this model and its transitive subclasses, for stores filtering in their query
   * language
   * @returns the values, empty when the model carries no Metadata
   */
  acceptedTypes(): string[] {
    if (!(this.model as any)?.Metadata?.Identifier) {
      return [];
    }
    return this.typeResolver().acceptedTypes(this.model);
  }

  /**
   * Whether a stored row belongs to this model, for stores filtering in memory
   * @param stored - the stored `__type`, undefined for an untyped row
   * @returns true when the row belongs to this model (always without Metadata)
   */
  belongsToModel(stored?: string): boolean {
    if (!(this.model as any)?.Metadata?.Identifier) {
      return true;
    }
    return this.typeResolver().belongsToModel(this.model, stored, this.tableRoot);
  }

  /**
   * Whether an operation by key reaches a stored row: a row of this model, or one whose type tells no model (see
   * {@link undeterminedTypes}). Only the record of another model is not found.
   * @param stored - the stored `__type`, undefined for an untyped row
   * @returns true when the row is reachable
   */
  reachesRow(stored?: string): boolean {
    return this.belongsToModel(stored) || this.typeResolver().isUndetermined(stored);
  }

  /**
   * The type stored under a key, whatever the model of the row
   *
   * A store which does not override it only tells the rows it reaches from the missing ones.
   * @param primaryKey - the key, or an object holding the key fields
   * @returns the stored type, null for an untyped row, undefined when nothing is stored under the key
   */
  async storedTypeAt(primaryKey: any): Promise<string | null | undefined> {
    return (await this.exists(primaryKey)) ? ((this.model as any)?.Metadata?.Identifier ?? null) : undefined;
  }

  /**
   * Whether a composite key may have two storage entries, see {@link locate}: false for a store keeping its fields
   * apart, or accepting one form only
   */
  protected readonly formerKeys: boolean = true;

  /**
   * What the storage holds for a key: its own row, else a row that may be in its place
   * @param primaryKey - the key, or an object holding the key fields
   * @returns undefined for nothing, else the stored type, and whether the row is stored for this very key
   */
  async rowOf(primaryKey: any): Promise<{ type: string | null; own: boolean } | undefined> {
    const key: any = this.getPrimaryKey(primaryKey);
    const former = this.formerKeys ? this.formerUID(key) : undefined;
    if (former === undefined) {
      const type = await this.storedTypeAt(primaryKey);
      return type === undefined ? undefined : { type, own: true };
    }
    let unknown: { type: string | null; own: boolean } | undefined;
    let other: { type: string | null; own: boolean } | undefined;
    for (const uid of [former, key.toString()]) {
      const at = this.keyStoredAt(key, uid);
      const entry = await this.entryAt(at);
      if (!entry) {
        continue;
      }
      const type = entry.record ? ((await this.storedTypeAt(at)) ?? null) : entry.type!;
      if (entry.record && this.isStoredKey(entry.record, key) && this.reachesRow(type ?? undefined)) {
        return { type, own: true };
      }
      if (type && this.unknownTypeError(type, key)) {
        // Its fields cannot be read: it may be the record of this key
        unknown ??= { type, own: true };
      }
      other ??= { type, own: false };
    }
    return unknown ?? other;
  }

  /**
   * Read a storage entry: its record, or the type of a row this model does not reach
   *
   * The two are read apart. A type of this model after a record that was not found is the one of a record written in
   * between: the entry is read again.
   * @param at - a key addressing the entry
   * @returns undefined for an empty entry, or one that keeps changing: a write then finds out
   */
  protected async entryAt(at: any): Promise<{ record?: any; type?: string | null } | undefined> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return { record: await this.readEntry(at) };
      } catch (err) {
        if (!(err instanceof ModelNotFoundError)) throw err;
      }
      const type = await this.storedTypeAt(at);
      if (type === undefined) {
        return undefined;
      }
      if (!this.reachesRow(type ?? undefined)) {
        return { type };
      }
    }
    return undefined;
  }

  /**
   * Remove the row of a key if it still has the given type, whatever its model: only for a second key, which nothing
   * but the framework uses
   * @param _primaryKey - the key
   * @param _type - the type found, null for an untyped row
   */
  async discardRow(_primaryKey: any, _type: string | null): Promise<void> {}

  /**
   * Whether a stored type names this model for sure: an untyped row, or one typed as the Webda 3 base model, does not
   * @param stored - the stored `__type`
   * @returns true when the type is one of this model
   */
  namesModel(stored: string | null): boolean {
    const resolver = this.typeResolver();
    return !resolver.isUndetermined(stored) && resolver.belongsToModel(this.model, stored);
  }

  /**
   * The error to answer when the application does not know the type of a row, which is then not a missing one
   * @param stored - the stored type
   * @param primaryKey - the key of the row
   * @returns the error, undefined when the type is absent or the one of a model
   */
  unknownTypeError(stored: string | null, primaryKey: any): UnknownStoredTypeError | undefined {
    const resolver = this.typeResolver();
    // Without application, the resolver only knows this model: another type is the one of a neighbour
    if (resolver.exactOnly || resolver.isUndetermined(stored)) {
      return undefined;
    }
    const { model, candidates } = resolver.resolve(stored!);
    return model ? undefined : new UnknownStoredTypeError(String(this.getPrimaryKey(primaryKey)), stored!, candidates);
  }

  /**
   * The type a row keeps when it is written over: a row whose type tells no model stays as it is, as nothing proves
   * it is one of this model
   * @param stored - the stored type, null or undefined for an untyped row
   * @param declared - the type of the object written, undefined for plain data
   * @returns the type to store, undefined for none
   */
  protected writtenType(stored: string | null | undefined, declared?: string): string | undefined {
    if (this.typeResolver().isUndetermined(stored)) {
      return stored ?? undefined;
    }
    return declared ?? this.legacyTypeRewrites()[stored!.toLowerCase()] ?? stored!;
  }

  /**
   * Stored types that tell no model, for stores checking the row of a key in their query language
   *
   * Such a row was written by an earlier version. Any model may have, so each one still reaches it by key, and the
   * queries of the table root alone list it.
   * @returns the types, the empty one included
   */
  protected undeterminedTypes(): string[] {
    const names = [WEBDA3_ROOT_IDENTIFIER, "CoreModel"].flatMap(name => [name, name.toLowerCase()]);
    return ["", ...names.filter(name => this.typeResolver().isUndetermined(name))];
  }

  /**
   * Whether the store can keep a record of its framework models under a second key, see {@link secondKeyView}
   */
  protected readonly secondKeys: boolean = true;

  /**
   * View of this repository addressing its records by their second key: the one of a framework record whose own key is
   * taken by a record of the application (see `StorageNamespace`)
   * @returns the view, undefined for a model without namespace
   */
  secondKeyView(): this | undefined {
    const prefix = secondKeyPrefix(this.model);
    if (!prefix || !this.secondKeys) {
      return undefined;
    }
    const view = Object.create(this);
    view.getPrimaryKey = (object: any): any => {
      if (object?.[SECOND_KEY]) {
        return object;
      }
      const key: any = this.getPrimaryKey(object, true);
      // Built on the fields: the entry a composite key is found at depends on what else is stored
      const own =
        this.pks.length === 1
          ? key.toString()
          : encodePrimaryKey(
              this.pks.map(pk => key[pk]),
              this.separator
            );
      const uid = secondKey(prefix, own);
      return Object.defineProperties(Object.fromEntries(this.pks.map(pk => [pk, key[pk]])), {
        [SECOND_KEY]: { value: true },
        [WEBDA_LEGACY_UID]: { value: uid },
        toString: { value: () => uid }
      });
    };
    return view;
  }

  /**
   * The type to store for an object given to a write: the one of its class. Plain data has none, and neither has an
   * object outside of this model family: the row then keeps its stored type. A `__type` found on the object is never
   * read, as its fields may come from a client.
   * @param item - the object to write
   * @returns the model identifier, undefined when the object does not tell
   */
  protected declaredType(item: any): string | undefined {
    const clazz = Object.getPrototypeOf(Object(item))?.constructor;
    if (!clazz || clazz === Object) {
      return undefined;
    }
    const identifier = this.typeResolver().getIdentifier(clazz) ?? clazz.Metadata?.Identifier;
    return identifier && this.belongsToModel(identifier) ? identifier : undefined;
  }

  /**
   * Fields to write from the data of a caller: `__type`, the stored class of a row, is written by the repository only
   * @param data - the data of the caller, left as given
   * @returns the data without `__type`
   */
  protected withoutType<O>(data: O): O {
    if (!data || !Object.prototype.propertyIsEnumerable.call(data, "__type")) {
      return data;
    }
    const { __type, ...fields } = spreadAll(data) as any;
    return fields;
  }

  /**
   * Whether a write condition holds, for stores checking it in memory. An `undefined` or `null` expected value means
   * the field is absent; a date or a link matches its stored form.
   * @param item - the stored object
   * @param field - the field to check, dotted for a nested one, or a list of them
   * @param expected - the expected value, or the list of them for a list of fields
   * @returns true when the condition holds
   */
  protected matchesCondition(item: any, field: string | string[], expected: any): boolean {
    if (Array.isArray(field)) {
      return field.every((name, index) => this.matchesCondition(item, name, expected[index]));
    }
    let value = item;
    for (const segment of field.split(".")) {
      value = value === undefined || value === null ? undefined : value[segment];
    }
    const plain = (v: any) => (typeof v?.toJSON === "function" ? v.toJSON() : v) ?? undefined;
    return plain(value) === plain(expected);
  }

  /**
   * Whether the write condition of a collection item holds, for stores checking it in memory
   *
   * No condition is given when both the field and the value are undefined. Without a field, the value is compared to
   * the item itself (a collection of strings). A condition never holds without the index of an existing item: there
   * is nothing to compare when appending.
   * @param items - the stored collection
   * @param index - the index of the item
   * @param field - the field of the item to check
   * @param expected - the expected value
   * @returns true when the condition holds or none is given
   */
  protected matchesItemCondition(items: any, index: number | undefined, field: any, expected: any): boolean {
    if (!this.hasItemCondition(field, expected)) {
      return true;
    }
    if (!Array.isArray(items) || index === undefined || !(index in items)) {
      return false;
    }
    return field === undefined || field === null
      ? this.matchesCondition({ item: items[index] }, "item", expected)
      : this.matchesCondition(items[index], String(field), expected);
  }

  /**
   * Whether a collection write carries a condition
   * @param field - the field of the item to check
   * @param expected - the expected value
   * @returns false when neither is given
   */
  protected hasItemCondition(field: any, expected: any): boolean {
    return (field !== undefined && field !== null) || (expected !== undefined && expected !== null);
  }

  /**
   * Stored types naming a strict ancestor of the table root (e.g. `UuidModel` in a table of an application model),
   * for stores filtering in their query language: such rows belong to the table root, like untyped rows
   * @returns the types, empty when the table root is unknown or this model does not own the untyped rows
   */
  protected tableRootAncestorTypes(): string[] {
    const root: any = this.tableRoot;
    if (!root || !(this.model as any)?.Metadata?.Identifier) {
      return [];
    }
    // Untyped rows belong to the table root and its ancestors only
    if (root !== this.model && !(root.prototype instanceof (this.model as any))) {
      return [];
    }
    const resolver = this.typeResolver();
    const types: string[] = [];
    for (let clazz = Object.getPrototypeOf(root); clazz && clazz !== Function.prototype;) {
      if (Object.prototype.hasOwnProperty.call(clazz, "Metadata") && clazz.Metadata?.Identifier) {
        // acceptedTypes lists the whole family of the ancestor: only the names resolving to the ancestor itself
        const names = resolver.knows(clazz)
          ? resolver.acceptedTypes(clazz).filter(name => resolver.resolveStoredType(name) === clazz)
          : [clazz.Metadata.Identifier];
        types.push(...names.filter(name => !types.includes(name)));
      }
      clazz = Object.getPrototypeOf(clazz);
    }
    // Webda 3 rows typed as its base model belong to the root even when it does not extend it
    const webda3Root = resolver.resolveStoredType(WEBDA3_ROOT_IDENTIFIER);
    if (webda3Root && resolver.isTableRootAncestor(root, webda3Root) && !(root.prototype instanceof webda3Root)) {
      const names = resolver.acceptedTypes(webda3Root).filter(name => resolver.resolveStoredType(name) === webda3Root);
      types.push(...names.filter(name => !types.includes(name)));
    }
    return types;
  }

  /**
   * Stored types a write of this model family rewrites, for stores updating rows in place: each form of a model
   * (current, short, lower-case, alias) to its current identifier, and the ancestor types of the table root to the
   * table root identifier
   * @returns the current identifier by lower-cased stored type, empty when the model carries no Metadata
   */
  protected legacyTypeRewrites(): Record<string, string> {
    if (!(this.model as any)?.Metadata?.Identifier) {
      return {};
    }
    const resolver = this.typeResolver();
    const rewrites: Record<string, string> = {};
    const rootIdentifier = this.tableRoot
      ? (resolver.getIdentifier(this.tableRoot) ?? (this.tableRoot as any).Metadata?.Identifier)
      : undefined;
    if (rootIdentifier) {
      // A type which tells no model is kept: nothing proves the row is one of the table root
      for (const name of this.tableRootAncestorTypes().filter(type => !resolver.isUndetermined(type))) {
        rewrites[name.toLowerCase()] = rootIdentifier;
      }
    }
    // An accepted type always resolves to a class of the resolver, which has an identifier
    for (const name of this.acceptedTypes()) {
      rewrites[name.toLowerCase()] = resolver.getIdentifier(resolver.resolveStoredType(name)!)!;
    }
    return rewrites;
  }

  /**
   * Build the model instance to create from the incoming data
   *
   * Primary key fields that are undefined or null are dropped from the data so a
   * key generated by the model constructor (e.g. UuidModel) is not overwritten.
   * Repositories must read the storage key from the returned instance.
   *
   * @param data - the incoming data
   * @returns the model instance
   */
  protected buildItem(data: Helpers<InstanceType<T>>): InstanceType<T> {
    // An instance of the model is stored as is: copying it would drop the fields held in accessors
    if (data instanceof this.model) {
      return data as InstanceType<T>;
    }
    let input: any = this.withoutType(data);
    if (input && this.pks.some(k => k in input && (input[k] === undefined || input[k] === null))) {
      input = spreadAll(input);
      for (const k of this.pks) {
        if (input[k] === undefined || input[k] === null) {
          delete input[k];
        }
      }
    }
    // Build a fresh instance and copy the incoming fields onto it. Most model
    // constructors ignore their arguments (only RegistryEntry and a few others
    // assign them), so `new this.model(data)` alone would drop the fields.
    const item = new this.model(input) as InstanceType<T>;
    if (typeof (item as any).load === "function") {
      (item as any).load(input);
    } else {
      assignAll(item as any, input);
    }
    return item;
  }

  /**
   * Return a ref from the uuid
   * @param uid - the serialized primary key
   * @returns a model reference with create capability
   */
  fromUID(uid: string): ModelRefWithCreate<InstanceType<T>> {
    return this.ref(this.parseUID(uid));
  }

  /**
   * Parse a serialized primary key
   *
   * A composite key is read with {@link decodePrimaryKey}, the reverse of the encoding `getPrimaryKey()` and
   * `getUID()` write. One that is not the string form of a key is offered to the model's optional
   * `static parseLegacyUID(uid)` hook (see `WEBDA_LEGACY_UID`): the returned key keeps the raw uid as its
   * string form so it addresses the legacy storage entry. Without a hook, or when the hook declines, the
   * uid is rejected.
   * @override
   */
  parseUID(uid: string, forceObject?: boolean): PrimaryKeyType<InstanceType<T>> | PrimaryKey<InstanceType<T>> {
    if (this.pks.length === 1) {
      return forceObject
        ? ({ [this.pks[0]]: uid } as PrimaryKey<InstanceType<T>>)
        : (uid as PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]>);
    }
    let parts = decodePrimaryKey(uid, this.pks.length, this.separator);
    if (!parts) {
      const legacy = this.parseLegacyUID(uid);
      if (legacy) {
        return legacy;
      }
      // Written before the encoding (a stored link): a `%` that escapes nothing still leaves one way to read it
      parts = uid.split(this.separator);
      if (parts.length !== this.pks.length) {
        throw new Error(`Invalid UID: ${uid}`);
      }
    }
    const result = {} as PrimaryKey<InstanceType<T>>;
    for (let i = 0; i < this.pks.length; i++) {
      result[this.pks[i] as keyof InstanceType<T>] = parts[i] as any;
    }
    return result;
  }

  /**
   * Parse a uid through the model's `parseLegacyUID` hook
   * @param uid - the raw storage key
   * @returns a key whose string form is the raw uid, or undefined when the model does not recognise it
   */
  protected parseLegacyUID(uid: string): PrimaryKey<InstanceType<T>> | undefined {
    const parsed = (this.model as any)?.parseLegacyUID?.(uid);
    if (!parsed || typeof parsed !== "object") {
      return undefined;
    }
    return this.keyStoredAt(parsed, uid);
  }

  /**
   * A primary key addressing the storage entry `uid`, whatever its canonical string form is
   * @param fields - the primary key fields
   * @param uid - the storage key
   * @returns the key, its string form being `uid`
   */
  protected keyStoredAt(fields: any, uid: string): any {
    const key: any = { ...fields };
    Object.defineProperty(key, WEBDA_LEGACY_UID, { value: uid, enumerable: false });
    Object.defineProperty(key, "toString", { value: () => uid, enumerable: false });
    return key;
  }

  /**
   * The string form a composite key had before its fields were escaped: joined as they are
   * @param key - a composite primary key, as `getPrimaryKey()` returns it
   * @returns the former string form, undefined when it is the canonical one
   */
  protected formerUID(key: any): string | undefined {
    if (this.pks.length === 1 || key[WEBDA_LEGACY_UID] !== undefined) {
      return undefined;
    }
    const former = this.pks.map(field => String(key[field])).join(this.separator);
    return former === key.toString() ? undefined : former;
  }

  /**
   * Whether a storage key is a string form, former or current, of the key of an object
   * @param object - the object
   * @param uid - the storage key
   * @returns true when it is
   */
  isKeyOf(object: any, uid: string): boolean {
    const key: any = this.getPrimaryKey(object, true);
    return key.toString() === uid || (this.formerKeys && this.formerUID(key) === uid);
  }

  /**
   * Whether an object found in the storage is the one of a key: two keys may share a former string form
   * @param object - the object stored
   * @param key - the primary key looked for
   * @returns true when its key fields are the ones of `key`
   */
  protected isStoredKey(object: any, key: any): boolean {
    return this.pks.every(field => String(object[field]) === String(key[field]));
  }

  /**
   * Choose the storage entry of a key from what its two possible entries hold (true: its record, false: another
   * record, undefined: nothing)
   *
   * A record is written under its former string form when it is free, so a process of the previous version finds it
   * and a record written by one stays where it is; the canonical form is used when the former one belongs to another
   * key.
   * @param key - the primary key
   * @param former - its former string form
   * @param atFormer - what the former entry holds
   * @param atCanonical - what the canonical entry holds
   * @param create - whether the entry is the one of a record to create
   * @returns the key addressing the entry
   * @throws ModelNotFoundError when no entry can hold the record
   */
  protected chooseStorageKey(key: any, former: string, atFormer?: boolean, atCanonical?: boolean, create = false): any {
    if (atFormer || (create && atFormer === undefined && !atCanonical)) {
      return this.keyStoredAt(key, former);
    }
    if (atCanonical === false && !create) {
      throw new ModelNotFoundError(key.toString());
    }
    return this.keyStoredAt(key, key.toString());
  }

  /**
   * What an entry holds for {@link chooseStorageKey} when the record of the key is not found there: the record of
   * another model takes the entry too
   * @param type - the stored type, null for an untyped row, undefined for an empty entry
   * @param key - the primary key
   * @param create - whether the entry is the one of a record to create
   * @returns false when the entry is taken, undefined when it is empty
   * @throws UnknownStoredTypeError for a creation: a row of a type the application does not know may be the record
   */
  protected heldByAnother(type: string | null | undefined, key: any, create: boolean): false | undefined {
    if (type === undefined) {
      return undefined;
    }
    const unknown = create && this.unknownTypeError(type, key);
    if (unknown) {
      throw unknown;
    }
    return false;
  }

  /**
   * Find the storage entry of a primary key
   *
   * Every store calls it through {@link readAt}, {@link existsAt}, {@link createAt} and {@link writeAt} in its
   * operations on one object. Only a composite key whose fields hold the separator or `%` has two possible entries,
   * and costs a read of them. The entry may hold the record of another key by the time of the write: see
   * {@link storedKeyFields}.
   * @param primaryKey - a primary key, or an object holding its fields
   * @param create - whether the object is about to be created
   * @returns the key to use, `getPrimaryKey()` of which has the storage key as string form
   */
  protected async locate(primaryKey: any, create: boolean = false): Promise<any> {
    const key: any = this.getPrimaryKey(primaryKey);
    const former = this.formerKeys ? this.formerUID(key) : undefined;
    if (former === undefined) {
      return primaryKey;
    }
    let record: any;
    const holds = async (uid: string): Promise<boolean | undefined> => {
      const entry = await this.entryAt(this.keyStoredAt(key, uid));
      if (!entry?.record) {
        return this.heldByAnother(entry?.type, key, create);
      }
      const own = this.isStoredKey(entry.record, key);
      if (own) record = entry.record;
      return own;
    };
    const atFormer = await holds(former);
    const atCanonical = atFormer ? undefined : await holds(key.toString());
    const located = this.chooseStorageKey(key, former, atFormer, atCanonical, create);
    return Object.defineProperty(located, LOCATED, { value: { record }, enumerable: false });
  }

  /**
   * Read a storage entry for {@link locate}: a store whose reads may be late overrides it, to see the last write
   * @param located - a key addressing the entry
   * @returns the object stored there
   * @throws ModelNotFoundError when the entry is empty
   */
  protected async readEntry(located: any): Promise<any> {
    return this.get(located);
  }

  /**
   * Read a record: the one `locate()` found and compared for a key with two entries, never what the entry holds after
   * @param primaryKey - the primary key
   * @param read - the read of the store, for a key with one entry
   * @returns the record
   * @throws ModelNotFoundError when there is none
   */
  protected async readAt<R>(primaryKey: any, read: (located: any) => Promise<R>): Promise<R> {
    const located = await this.locate(primaryKey);
    if (!located[LOCATED]) {
      return read(located);
    }
    if (!located[LOCATED].record) {
      throw new ModelNotFoundError(located.toString());
    }
    return located[LOCATED].record;
  }

  /**
   * {@link readAt} for `exists`
   * @param primaryKey - the primary key
   * @param exists - the check of the store, for a key with one entry
   * @returns true when the record exists
   */
  protected async existsAt(primaryKey: any, exists: (located: any) => Promise<boolean>): Promise<boolean> {
    try {
      const located = await this.locate(primaryKey);
      return located[LOCATED] ? located[LOCATED].record !== undefined : await exists(located);
    } catch (err) {
      if (err instanceof ModelNotFoundError) return false;
      throw err;
    }
  }

  /**
   * Write an existing record where `locate()` finds it
   *
   * The write has to hold the {@link storedKeyFields} in its own condition. When it fails, the record is looked up
   * once more: it is written where it is now, unless that is the same entry or it is gone.
   * @param primaryKey - the primary key, or an object holding its fields
   * @param write - the conditional write of the store
   * @returns the result of the write
   */
  protected async writeAt<R>(primaryKey: any, write: (located: any) => Promise<R>): Promise<R> {
    return this.retryAt(primaryKey, write, false);
  }

  /**
   * {@link writeAt} for `compareAndSet`: a record that is not found does not hold the expected value
   * @param primaryKey - the primary key
   * @param set - the conditional write of the store
   * @returns the result of the write, false when no entry can hold the record
   */
  protected async setAt(
    primaryKey: any,
    set: (located: any) => Promise<boolean | undefined>
  ): Promise<boolean | undefined> {
    try {
      return await this.writeAt(primaryKey, set);
    } catch (err) {
      if (err instanceof ModelNotFoundError) return false;
      throw err;
    }
  }

  /**
   * {@link writeAt} for a new record: the write has to fail when the entry is taken
   *
   * Two callers may choose different entries, when the record of another key comes or goes meanwhile. Each one looks at
   * the other entry once its record is written, so the last one to write sees both: it removes its own and starts
   * again, until one record is left.
   * @param item - the record
   * @param write - the write of the store
   * @returns the result of the write
   */
  protected async createAt<R>(item: any, write: (located: any) => Promise<R>): Promise<R> {
    const key: any = this.getPrimaryKey(item);
    for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt++) {
      let at: any;
      const result = await this.retryAt(
        item,
        located => {
          at = located;
          return write(located);
        },
        true
      );
      if (!at[LOCATED]) {
        return result;
      }
      const uid = at.toString() === key.toString() ? this.formerUID(key)! : key.toString();
      const twin = await this.entryAt(this.keyStoredAt(key, uid));
      if (!twin?.record || !this.isStoredKey(twin.record, key)) {
        return result;
      }
      await this.delete(at);
    }
    throw new AlreadyExistsError(key);
  }

  /**
   * Implement {@link writeAt} and {@link createAt}
   * @param primaryKey - the primary key, or an object holding its fields
   * @param write - the write of the store
   * @param create - whether the record is about to be created
   * @returns the result of the write
   */
  private async retryAt<R>(primaryKey: any, write: (located: any) => Promise<R>, create: boolean): Promise<R> {
    const located = await this.locate(primaryKey, create);
    try {
      return await write(located);
    } catch (err) {
      if (!located[LOCATED]) throw err;
      const again = await this.locate(primaryKey, create).catch(() => undefined);
      if (!again || again.toString() === located.toString() || !(create || again[LOCATED].record)) throw err;
      return write(again);
    }
  }

  /**
   * The key fields the entry of a located key has to hold for a write to apply, as its record stores them
   * @param located - the key given by {@link writeAt}
   * @returns the values by field, in their JSON form, empty for a key with one entry
   */
  protected storedKeyFields(located: any): Record<string, any> {
    if (!located[LOCATED]) {
      return {};
    }
    const holder = located[LOCATED].record ?? located;
    return JSON.parse(JSON.stringify(Object.fromEntries(this.pks.map(field => [field, holder[field]]))));
  }

  /**
   * {@link storedKeyFields} for a store that checks the entry it read in the same transaction
   * @param located - the key given by {@link writeAt}
   * @param stored - reads the object the entry holds
   * @returns false when the entry holds the record of another key
   */
  protected holdsLocated(located: any, stored: () => any): boolean {
    return !located[LOCATED] || this.isStoredKey(stored(), located);
  }

  /**
   * List the records whose string key changed when the fields of composite keys were escaped
   *
   * The records need no migration. What was written from their former string form does: the names of their binaries,
   * the authentication of their sealed fields, an external index.
   */
  async *formerUIDs(): AsyncGenerator<{ key: PrimaryKey<InstanceType<T>>; uid: string; former: string }> {
    if (this.pks.length === 1) {
      return;
    }
    for await (const object of this.iterate("")) {
      const key: any = this.getPrimaryKey(object, true);
      const former = this.formerUID(key);
      if (former !== undefined) {
        yield { key, uid: key.toString(), former };
      }
    }
  }

  /** @override */
  excludePrimaryKey(object: any): any {
    const pkFields = (object.PrimaryKey || this.pks || []) as Array<keyof T>;
    const result = spreadAll(object);
    for (const field of pkFields) {
      delete result[field];
    }
    return result;
  }

  /** Get the primary key value for an object as a scalar or string. */
  getPrimaryKey(object: any, forceObject?: false): PrimaryKeyType<InstanceType<T>>;
  /** Get the primary key value for an object as a structured key object. */
  getPrimaryKey(object: any, forceObject: true): PrimaryKey<InstanceType<T>>;
  /** @override */
  getPrimaryKey(object: any, forceObject?: boolean): PrimaryKeyType<InstanceType<T>> | PrimaryKey<InstanceType<T>> {
    if (object === undefined || object === null) {
      throw new Error("Cannot get primary key of undefined/null");
    }
    const pkFields = (object[WEBDA_PRIMARY_KEY] || this.pks || []) as Array<keyof InstanceType<T>>;
    if (pkFields.length === 0) {
      throw new Error("No primary key defined on model " + this.model?.name);
    }
    // The key of a single-field model
    if (pkFields.length === 1 && (["boolean", "bigint"].includes(typeof object) || object instanceof Date)) {
      return (forceObject ? { [pkFields[0]]: object, toString: () => String(object) } : object) as any;
    }
    // Scalar value (string or number) — treat as the PK value directly
    if (typeof object === "string" || typeof object === "number") {
      if (pkFields.length === 1) {
        if (forceObject) {
          return { [pkFields[0]]: object, toString: () => object.toString() } as PK<T, any>;
        }
        return object as any;
      }
      // Composite key passed as string — parse it
      object = this.parseUID(object as string);
    }
    // A key parsed from a legacy uid already addresses its raw storage entry
    if (object[WEBDA_LEGACY_UID] !== undefined) {
      return object;
    }
    // Single PK field
    if (pkFields.length === 1) {
      const field = pkFields[0];
      const value = object[field];
      if (value !== undefined) {
        if (forceObject) {
          return { [field]: value, toString: () => value.toString() } as PK<T, any>;
        }
        return value as any;
      }
      // Value not found — try constructing the model to extract it
      if (this.model) {
        const instance = new this.model(object) as any;
        instance.load?.(object);
        const extracted = instance[field];
        if (extracted !== undefined) {
          if (forceObject) {
            return { [field]: extracted, toString: () => extracted.toString() } as PK<T, any>;
          }
          return extracted as any;
        }
      }
      throw new Error(`Missing primary key field '${String(field)}' on object`);
    }
    // Composite key — extract each field
    if (pkFields.some(f => object[f] === undefined) && this.model) {
      const instance = new this.model(object) as InstanceType<T>;
      (instance as any).load?.(object);
      object = instance;
    }
    if (pkFields.some(f => object[f] === undefined)) {
      throw new Error(`Missing primary key fields: ${pkFields.filter(f => object[f] === undefined).join(", ")}`);
    }

    // Build composite key object
    const key = pkFields.reduce((acc, field) => {
      (acc as any)[field] = object[field];
      return acc;
    }, {} as any);
    key.toString = () =>
      encodePrimaryKey(
        pkFields.map(field => key[field]),
        this.separator
      );
    return key;
  }

  /**
   * Refuse a primary key no backend can store safely, before any of them builds a file name, a row key or a
   * document id from it
   *
   * Each key field must be text, a finite number, a boolean, a bigint, a date or a link, not empty and free of
   * control characters, and the stored form of the key at most `MAX_KEY_LENGTH` bytes. A key read through the model
   * `parseLegacyUID` hook is checked as the raw text it addresses.
   * @param primaryKey - a key, or an object holding the key fields
   * @param check - the check of each value, {@link keyText} to only refuse what is not a key at all
   * @returns the stored form of the key
   * @throws InvalidKeyError when the key is refused
   */
  checkKey(primaryKey: any, check: (value: unknown) => unknown = assertKeyValue): string {
    if (typeof primaryKey === "string" || typeof primaryKey === "number") {
      // Before a composite key is split: the text is checked whole
      check(primaryKey);
    }
    const key: any = this.getPrimaryKey(primaryKey);
    if (key?.[WEBDA_LEGACY_UID] !== undefined) {
      check(key[WEBDA_LEGACY_UID]);
    } else if (this.pks.length > 1) {
      for (const field of this.pks) {
        check(key[field]);
      }
    } else {
      check(key);
    }
    const stored = String(key);
    if (check === assertKeyValue) {
      assertKeyLength(stored);
    }
    return stored;
  }

  /** @override */
  getUID(object: any): string {
    return this.getPrimaryKey(object).toString();
  }

  /**
   * Create the object, or patch the one stored under its key
   *
   * The store decides each write on its own: a creation is only applied on a free key, a patch on an existing object.
   * An upsert whose write is refused because another one created or deleted the object meanwhile takes the other
   * path: upserts of one key started together end as one creation followed by patches, none of them fails and none
   * is lost.
   * @override
   */
  async upsert(data: Helpers<InstanceType<T>>): Promise<InstanceType<T>> {
    const key = this.getPrimaryKey(data);
    for (let attempt = 1; ; attempt++) {
      try {
        if (await this.exists(key)) {
          await this.patch(key, data as InstanceType<T>);
          return forUpdate(markLoaded((await this.get(key)) as InstanceType<T>));
        }
        return await this.create(data);
      } catch (err) {
        if (attempt >= UPSERT_ATTEMPTS || !(err instanceof ModelNotFoundError || isAlreadyExists(err))) {
          throw err;
        }
      }
    }
  }

  /** @override */
  async setAttribute<K extends PropertyPaths<InstanceType<T>>, L extends PropertyPaths<InstanceType<T>>>(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]> | string,
    attribute: K,
    value: PropertyPathType<InstanceType<T>, K>,
    conditionField?: L | null,
    condition?: PropertyPathType<InstanceType<T>, L> | JSONed<PropertyPathType<InstanceType<T>, L>>
  ): Promise<void> {
    return this.patch(this.getPrimaryKey(primaryKey), { [attribute]: value } as any, conditionField, condition);
  }

  /**
   * A backend stores every attribute, unless it says otherwise
   * @override
   */
  computesAttribute(_attribute: string): boolean {
    return false;
  }

  /**
   * A backend without its own atomic implementation writes nothing
   * @override
   */
  async compareAndSet(
    _primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]> | string,
    _path: (string | number)[],
    _expected: string,
    _value: string
  ): Promise<boolean | undefined> {
    return undefined;
  }

  /** @override */
  public ref(
    key: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]>
  ): ModelRefWithCreate<InstanceType<T>> {
    return new ModelRefWithCreate<InstanceType<T>>(key, this as any);
  }

  /** @override */
  async incrementAttribute<K extends PropertyPaths<InstanceType<T>>, L extends NumericPropertyPaths<InstanceType<T>>>(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]>,
    info: L | { property: L; value?: number },
    conditionField?: K | null,
    condition?: any
  ): Promise<void> {
    await this.incrementAttributes(primaryKey, [info as any], conditionField, condition);
  }

  abstract incrementAttributes<
    K extends PropertyPaths<InstanceType<T>>,
    L extends NumericPropertyPaths<InstanceType<T>>
  >(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]>,
    info: (L | { property: L; value?: number })[] | Record<L, number>,
    _conditionField?: K | null,
    _condition?: any
  ): Promise<void | Record<string, number>>;

  /**
   * Field paths of the model, from its metadata (`Reflection` and the stored, input and output schemas)
   *
   * Used to validate UPDATE SET targets.
   * @returns the field names, undefined when the model carries no field metadata (no validation then)
   */
  getAllowedFields(): string[] | undefined {
    const meta: any = (this.model as any)?.Metadata;
    const completionFields = this.getCompletionFields();
    const fields = new Set<string>([
      ...completionFields.map(f => f.name),
      ...Object.keys(meta?.Reflection ?? {}),
      ...Object.keys(meta?.Schemas?.Stored?.properties ?? {}),
      ...Object.keys(meta?.Schemas?.Input?.properties ?? {}),
      ...Object.keys(meta?.Schemas?.Output?.properties ?? {})
    ]);
    return fields.size ? [...fields] : undefined;
  }

  /**
   * Completion fields of the model, flattened from its schemas
   * @returns array of completion fields
   */
  getCompletionFields(): CompletionField[] {
    const meta: any = (this.model as any)?.Metadata;
    const schema = meta?.Schemas?.Stored || meta?.Schemas?.Output || meta?.Schemas?.Input;
    if (schema) {
      return fieldsFromSchema(schema);
    }
    return [];
  }

  /**
   * Parse a bulk statement and check it is of the expected type
   *
   * For an UPDATE, every SET target is checked: no primary key field, no `@serverOnly` attribute, not the
   * stored type (`__type`), no `constructor`/`prototype` segment, and a field of the model when its metadata lists them.
   * @param type - the expected statement type
   * @param statement - the statement string or its parsed form
   * @param params - values for the placeholders of a statement string
   * @returns the parsed statement
   * @throws WebdaQLError when the statement has another type or a SET target is refused
   * @throws SyntaxError when the statement does not parse, or a SET target is not a field of the model
   */
  protected async parseStatement(
    type: "DELETE" | "UPDATE",
    statement: string | WebdaQLQuery,
    params?: QueryParameters
  ): Promise<WebdaQLQuery> {
    const WebdaQL = await import("@webda/ql");
    let parsed: WebdaQLQuery;
    if (typeof statement === "string") {
      parsed = WebdaQL.parse(params !== undefined ? WebdaQL.bind(statement, params) : statement);
    } else {
      if (params !== undefined) {
        throw new WebdaQL.WebdaQLError("Parameters can only be bound to a statement string");
      }
      // A query object built or changed by code goes back through the grammar: no forged path, operator or value
      // reaches a backend
      parsed = WebdaQL.normalizeQuery(statement);
    }
    if (parsed.type !== type) {
      throw new WebdaQL.WebdaQLError(
        `${type === "DELETE" ? "deleteMany needs a" : "updateMany needs an"} ${type} statement, not ${parsed.type ?? "a filter"}`
      );
    }
    if (type === "UPDATE") {
      /* v8 ignore start */
      if (!parsed.assignments?.length) {
        throw new WebdaQL.WebdaQLError("UPDATE needs at least one SET assignment");
      }
      /* v8 ignore stop */
      const targets = parsed.assignments.map(a => a.field);
      for (const field of targets) {
        const segments = field.split(".");
        if (segments.some(s => !/^[A-Za-z0-9_]+$/.test(s))) {
          throw new WebdaQL.WebdaQLError(`UPDATE cannot set the field '${field}': empty or invalid path segment`);
        }
        if (this.pks.includes(segments[0])) {
          throw new WebdaQL.WebdaQLError(`UPDATE cannot change the primary key field '${field}'`);
        }
        // `__type` is the stored class of the object: written by the repository only
        if (segments[0] === "__type" || segments.some(s => s in Object.prototype || s === "prototype")) {
          throw new WebdaQL.WebdaQLError(`UPDATE cannot set the reserved field '${field}'`);
        }
        if (serverOnlySchemas(this.model).some(schema => isServerOnlyPath(schema, segments))) {
          throw new WebdaQL.WebdaQLError(`UPDATE cannot set the server-only field '${field}'`);
        }
        // The same field twice, or a field and one of its children: the result would depend on the store
        if (
          targets.some(other => other !== field && other.startsWith(`${field}.`)) ||
          targets.indexOf(field) !== targets.lastIndexOf(field)
        ) {
          throw new WebdaQL.WebdaQLError(`UPDATE sets '${field}' more than once`);
        }
      }
      const allowed = this.getAllowedFields();
      if (allowed) {
        WebdaQL.validateQueryFields(parsed, allowed);
      }
      // A bulk update is a write of each object: it sets their `@updatedAt`, unless the statement does
      const updatedAt = this.updatedAtAttribute();
      if (updatedAt && !targets.includes(updatedAt)) {
        parsed.assignments.push({ field: updatedAt, value: this.storedDate(new Date()) as any });
      }
    }
    return parsed;
  }

  /**
   * Set the assignments of an UPDATE on an object, creating the intermediate objects of dotted paths
   *
   * Targets were checked by {@link parseStatement}: letters, digits and `_` only, no `__` segment, no
   * `Object.prototype` member name.
   * @param target - the object to change in place
   * @param assignments - the SET assignments
   * @returns the target
   */
  protected applyAssignments<O>(target: O, assignments: Assignment[]): O {
    for (const { field, value } of assignments) {
      const segments = field.split(".");
      let current: any = target;
      for (const segment of segments.slice(0, -1)) {
        if (current[segment] === null || typeof current[segment] !== "object") {
          current[segment] = {};
        }
        current = current[segment];
      }
      current[segments[segments.length - 1]] =
        value !== null && typeof (value as any)?.resolve === "function" ? (value as any).resolve() : value;
    }
    return target;
  }

  /**
   * Keys of the objects matching the WHERE of a statement, collected before any change so an update changing a
   * WHERE field cannot meet the same object twice; at most LIMIT keys
   * @param statement - the parsed statement
   * @returns the primary keys
   */
  protected async collectStatementKeys(statement: WebdaQLQuery): Promise<PrimaryKeyType<InstanceType<T>>[]> {
    const keys: PrimaryKeyType<InstanceType<T>>[] = [];
    if (statement.limit !== undefined && statement.limit <= 0) {
      return keys;
    }
    for await (const object of this.iterate(statement.filter.toString())) {
      keys.push(this.getPrimaryKey(object));
      if (statement.limit && keys.length >= statement.limit) {
        break;
      }
    }
    return keys;
  }

  /**
   * Run one write of the generic fallback; an object deleted since the keys were collected is skipped
   * @param key - the primary key
   * @param write - the write
   * @returns true when written, false when the object is gone
   * @throws the write error when the object still exists
   */
  protected async writeIfPresent(key: PrimaryKeyType<InstanceType<T>>, write: () => Promise<void>): Promise<boolean> {
    try {
      await write();
      return true;
    } catch (err) {
      if (await this.exists(key)) {
        throw err;
      }
      return false;
    }
  }

  /**
   * Generic `deleteMany`: collect the matching keys (up to LIMIT), then delete them one by one with this
   * repository's `delete` primitive
   *
   * Used by stores without a native bulk delete. On a store repository the primitive emits no event.
   * @param statement - the DELETE statement or its parsed form
   * @param params - values for the placeholders
   * @returns the number of objects deleted
   */
  protected async deleteManyByKey(statement: string | WebdaQLQuery, params?: QueryParameters): Promise<number> {
    const parsed = await this.parseStatement("DELETE", statement, params);
    const keys = await this.collectStatementKeys(parsed);
    let count = 0;
    for (const key of keys) {
      if (await this.writeIfPresent(key, () => this.delete(key))) count++;
    }
    return count;
  }

  /**
   * Generic `updateMany`: collect the matching keys (up to LIMIT), then patch them one by one with this
   * repository's `patch` primitive. A dotted target reads the object to rewrite its top-level field.
   *
   * Used by stores without a native bulk update. On a store repository the primitive emits no event.
   * @param statement - the UPDATE statement or its parsed form
   * @param params - values for the placeholders
   * @returns the number of objects updated
   */
  protected async updateManyByKey(statement: string | WebdaQLQuery, params?: QueryParameters): Promise<number> {
    const parsed = await this.parseStatement("UPDATE", statement, params);
    const keys = await this.collectStatementKeys(parsed);
    const nested = parsed.assignments!.some(a => a.field.includes("."));
    let count = 0;
    for (const key of keys) {
      const patch: any = {};
      if (nested) {
        let current: any;
        try {
          current = await this.get(key);
        } catch (err) {
          if (await this.exists(key)) throw err;
          // Deleted since the keys were collected
          continue;
        }
        for (const { field } of parsed.assignments!) {
          const top = field.split(".")[0];
          // A deep copy of the current value, so the nested assignments keep its other fields
          patch[top] ??=
            current?.[top] === undefined ? undefined : withStoredForm(() => JSON.parse(JSON.stringify(current[top])));
        }
      }
      if (await this.writeIfPresent(key, () => this.patch(key, this.applyAssignments(patch, parsed.assignments!)))) {
        count++;
      }
    }
    return count;
  }

  /**
   * Delete in bulk: see {@link Repository.deleteMany}
   *
   * The generic implementation collects the matching keys then deletes them with `delete`; stores override it
   * with their native batch operation.
   * @override
   */
  async deleteMany(statement: string | WebdaQLQuery, params?: QueryParameters): Promise<number> {
    return this.deleteManyByKey(statement, params);
  }

  /**
   * Update in bulk: see {@link Repository.updateMany}
   *
   * The generic implementation collects the matching keys then patches them with `patch`; stores override it
   * with their native batch operation.
   * @override
   */
  async updateMany(statement: string | WebdaQLQuery, params?: QueryParameters): Promise<number> {
    return this.updateManyByKey(statement, params);
  }

  abstract query(
    query: string,
    params?: QueryParameters
  ): Promise<{ results: InstanceType<T>[]; continuationToken?: string }>;
  abstract iterate(query: string, params?: QueryParameters): AsyncGenerator<InstanceType<T>, any, any>;

  /**
   * Copy the known options (fallback, maxGroups, warn); undefined values keep the current ones
   * @override
   * @throws Error when maxGroups is not a positive integer or fallback is unknown
   */
  configureAggregation(options: Partial<AggregationOptions>): void {
    const { fallback, maxGroups, warn } = options ?? {};
    if (maxGroups !== undefined && !(Number.isInteger(maxGroups) && maxGroups > 0)) {
      throw new Error(`Invalid aggregation maxGroups '${maxGroups}': expected a positive integer`);
    }
    if (fallback !== undefined && !["allow", "warn", "deny"].includes(fallback)) {
      throw new Error(`Invalid aggregation fallback '${fallback}': expected allow, warn or deny`);
    }
    if (fallback !== undefined) this.aggregationOptions.fallback = fallback;
    if (maxGroups !== undefined) this.aggregationOptions.maxGroups = maxGroups;
    if (warn !== undefined) this.aggregationOptions.warn = warn;
  }

  /**
   * Configure the query monitoring policy, called by the owning store
   * @param options - options to override
   */
  configureMonitoring(options: Partial<QueryMonitorOptions>): void {
    Object.assign(this.monitorOptions, options);
  }

  /**
   * Safely invoke the onQuery callback without throwing into the caller
   * @param info - query execution info
   */
  protected safeOnQuery(info: QueryExecutionInfo): void {
    try {
      this.monitorOptions?.onQuery?.(info);
    } catch {
      // onQuery must never throw into the caller
    }
  }

  /**
   * Helper that times a query operation, catches and rethrows errors, and calls onQuery safely
   * @param operation - the query operation
   * @param query - the query string
   * @param fn - the async function to execute and time
   * @param details - optional callback to extract result count or pagination details
   * @returns the result of fn
   */
  protected async monitor<R>(
    operation: QueryOperation,
    query: string,
    fn: () => Promise<R>,
    details: ((r: R) => { count?: number; paginated?: boolean }) | ((r: R) => number)
  ): Promise<R> {
    const start = performance.now();
    const model = (this.model as any).Metadata?.Identifier ?? this.model.name;
    let result: R;
    try {
      result = await fn();
    } catch (err: any) {
      const duration = performance.now() - start;
      this.safeOnQuery({
        operation,
        model,
        query,
        duration,
        error: err
      });
      throw err;
    }
    const duration = performance.now() - start;
    let count: number | undefined;
    let paginated: boolean | undefined;
    const d = details(result);
    if (typeof d === "number") {
      count = d;
    } else {
      count = d.count;
      paginated = d.paginated;
    }
    this.safeOnQuery({
      operation,
      model,
      query,
      duration,
      count,
      paginated
    });
    return result;
  }

  /**
   * Keep the full generic signature here (not `spec: any`): concrete repositories are used
   * directly in code and tests, and must expose the typed rows.
   * @override
   */
  async aggregate<
    const G extends readonly PropertyPaths<InstanceType<T>>[] = [],
    const M extends Record<string, MetricSpec<InstanceType<T>>> = Record<string, MetricSpec<InstanceType<T>>>
  >(
    spec: AggregationSpec<InstanceType<T>, G, M>,
    params?: QueryParameters
  ): Promise<AggregationResult<AggregatedRow<InstanceType<T>, G, M>>> {
    const { toAggregationQuery } = await import("@webda/ql");
    return this.executeAggregation(toAggregationQuery(spec as any, params));
  }

  /**
   * Run a validated aggregation
   *
   * Backends override it to aggregate natively, and call super for the shapes they cannot translate.
   * The default streams iterate() into the in-memory Aggregator, under the fallback policy.
   * @param query - the validated aggregation
   * @returns the rows
   */
  protected async executeAggregation(query: AggregationQuery): Promise<AggregationResult<any>> {
    await this.checkAggregationFallback(query, "the backend has no native aggregation");
    return { rows: await this.aggregateInMemory(query), native: false };
  }

  /**
   * Apply the fallback policy before aggregating or counting in memory
   * @param query - the aggregation, undefined for a count
   * @param reason - why it cannot run natively
   * @throws AggregationError AGGREGATION_NOT_NATIVE when the policy is deny
   */
  protected async checkAggregationFallback(query: AggregationQuery | undefined, reason: string): Promise<void> {
    const { fallback, warn } = this.aggregationOptions;
    if (fallback === "allow") return;
    const model = (this.model as any)?.Metadata?.Identifier ?? this.model?.name;
    const operation = query ? `Aggregation on ${model} grouped by [${query.groupBy.join(", ")}]` : `Count on ${model}`;
    const message = `${operation} runs in memory: ${reason}`;
    if (fallback === "deny") {
      const { AggregationError } = await import("@webda/ql");
      throw new AggregationError("AGGREGATION_NOT_NATIVE", message);
    }
    const shape = `${query ? `group:${query.groupBy.join(",")}` : "count"}|${reason}`;
    if (!this.warnedAggregations.has(shape)) {
      this.warnedAggregations.add(shape);
      warn?.(message);
    }
  }

  /**
   * Parse the filter, refuse statements, drop ORDER BY / LIMIT / OFFSET and run {@link executeCount}
   * @override
   * @throws Error when max is not a positive integer
   */
  async count(filter?: string, params?: QueryParameters, options?: CountOptions): Promise<CountResult> {
    const max = options?.max;
    if (max !== undefined && !(Number.isSafeInteger(max) && max > 0)) {
      throw new Error(`Invalid count max '${max}': expected a positive integer`);
    }
    const WebdaQL = await import("@webda/ql");
    const source = filter ?? "";
    const parsed = WebdaQL.parse(params !== undefined ? WebdaQL.bind(source, params) : source);
    // DELETE / UPDATE / SELECT statements are not filters
    WebdaQL.assertFilterQuery(parsed);
    return this.executeCount(parsed.filter, max);
  }

  /**
   * Count the objects matching a validated filter
   *
   * Backends override it to count natively. The default scans iterate() in memory, under the fallback policy.
   * It does not go through {@link executeAggregation}: an aggregation has no cap.
   * @param filter - the filter, without ORDER BY, LIMIT or OFFSET
   * @param max - stop after max objects, undefined for an exact count
   * @returns the count
   */
  protected async executeCount(filter: Expression, max?: number): Promise<CountResult> {
    await this.checkAggregationFallback(undefined, "the backend has no native count");
    return { ...(await this.countInMemory(filter, max)), native: false };
  }

  /**
   * Count by streaming the filtered items, stopping at max + 1, or when the {@link scanBudget} of a client query is
   * spent: the value is then a lower bound
   * @param filter - the filter
   * @param max - stop after max objects, undefined for an exact count
   * @returns the value and its relation
   */
  protected async countInMemory(filter: Expression, max?: number): Promise<Omit<CountResult, "native">> {
    let n = 0;
    const scan = scanBudget();
    if (scan) {
      const { escape, parse } = await import("@webda/ql");
      let token: string | undefined;
      do {
        const query = `${filter.toString()} LIMIT 1000${token ? escape([" OFFSET ", ""], [token]) : ""}`.trim();
        const page = await this.query(parse(query) as any);
        n += page.results.length;
        token = page.continuationToken;
        if (max !== undefined && n > max) return { value: max, relation: "gte" };
        if (token && scan.exhausted) return { value: n, relation: "gte" };
      } while (token);
      return { value: n, relation: "eq" };
    }
    for await (const _item of this.iterate(filter.toString())) {
      // One past max proves the total is larger: closing the iterator stops the scan
      if (++n > (max ?? Number.POSITIVE_INFINITY)) break;
    }
    return max !== undefined && n > max ? { value: max, relation: "gte" } : { value: n, relation: "eq" };
  }

  /**
   * Aggregate by streaming the filtered items
   * @param query - the aggregation
   * @returns the rows
   */
  protected async aggregateInMemory(query: AggregationQuery): Promise<Record<string, unknown>[]> {
    const { Aggregator } = await import("@webda/ql");
    const aggregator = new Aggregator(query, this.aggregationOptions.maxGroups);
    for await (const item of this.iterate(query.filter.toString())) {
      aggregator.add(item);
    }
    return aggregator.rows();
  }
  abstract deleteItemFromCollection<
    K extends Extract<PropertyPaths<InstanceType<T>, any[]>, keyof InstanceType<T>>,
    L extends keyof ArrayElement<InstanceType<T>[K]>
  >(
    uuid: PrimaryKeyType<InstanceType<T>>,
    collection: K,
    index: number,
    itemWriteConditionField?: L,
    itemWriteCondition?: ArrayElement<InstanceType<T>[K]>[L]
  ): Promise<void>;
  abstract upsertItemToCollection<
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
  ): Promise<void>;
  abstract removeAttribute<L extends PropertyPaths<InstanceType<T>>, K extends PropertyPaths<InstanceType<T>>>(
    uuid: PrimaryKeyType<InstanceType<T>>,
    attribute: K,
    conditionField?: L | null,
    condition?: PropertyPathType<InstanceType<T>, L> | JSONed<PropertyPathType<InstanceType<T>, L>>
  ): Promise<void>;
  abstract get(primaryKey: PrimaryKeyType<InstanceType<T>>): Promise<Helpers<InstanceType<T>>>;

  /**
   * One read per key: a store that can read several at once overrides it
   * @override
   */
  async getMany(primaryKeys: PrimaryKeyType<InstanceType<T>>[]): Promise<(Helpers<InstanceType<T>> | undefined)[]> {
    return readOneByOne(primaryKeys, primaryKey => this.getOrUndefined(primaryKey));
  }

  /**
   * Read objects by groups of keys, with one request of the store per group
   *
   * A key with two possible storage entries (see {@link locate}) is read on its own.
   * @param primaryKeys - the primary keys
   * @param load - reads the records of a group, given as stored keys and as primary keys, by the text of their key:
   *   only the records {@link get} would find
   * @param build - builds an object from a record
   * @param options - `identify` gives the text of a key (the stored key by default), `size` the most keys of a
   *   request ({@link GET_MANY_SIZE} by default), `copy` a second record for a key given twice (`structuredClone` by
   *   default)
   * @param options.identify - text of a key
   * @param options.size - most keys of a request
   * @param options.copy - copies a record
   * @returns the objects in the order of the keys, undefined for the ones that do not exist
   */
  protected async getByGroups<R>(
    primaryKeys: PrimaryKeyType<InstanceType<T>>[],
    load: (keys: string[], primaryKeys: any[]) => Promise<Map<string, R>>,
    build: (record: R) => any,
    options: { identify?: (primaryKey: any) => string; size?: number; copy?: (record: R) => R } = {}
  ): Promise<(Helpers<InstanceType<T>> | undefined)[]> {
    const identify = options.identify ?? (primaryKey => this.getPrimaryKey(primaryKey).toString());
    const size = options.size ?? GET_MANY_SIZE;
    const copy = options.copy ?? structuredClone;
    const alone = (primaryKey: any) => this.formerKeys && this.formerUID(this.getPrimaryKey(primaryKey)) !== undefined;
    const keys = primaryKeys.map(primaryKey => (alone(primaryKey) ? undefined : identify(primaryKey)));
    const unique = [...new Map(keys.flatMap((key, i) => (key === undefined ? [] : [[key, primaryKeys[i]]])))];
    const groups: Promise<Map<string, R>>[] = [];
    for (let i = 0; i < unique.length; i += size) {
      const group = unique.slice(i, i + size);
      groups.push(
        load(
          group.map(([key]) => key),
          group.map(([, primaryKey]) => primaryKey)
        )
      );
    }
    const single = readOneByOne(
      primaryKeys.filter((_, i) => keys[i] === undefined),
      primaryKey => this.getOrUndefined(primaryKey)
    );
    const [found, singles] = await Promise.all([Promise.all(groups), single]);
    const built = new Set<string>();
    return keys.map(key => {
      if (key === undefined) {
        return singles.shift();
      }
      const record = found.find(group => group.has(key))?.get(key);
      if (record === undefined) {
        return undefined;
      }
      // Each caller gets its own object, as from two reads
      const again = built.has(key);
      built.add(key);
      return build(again ? copy(record) : record);
    });
  }

  /**
   * {@link get} answering undefined for an object that does not exist
   * @param primaryKey - the primary key
   * @returns the object, undefined when it does not exist
   */
  protected async getOrUndefined(primaryKey: PrimaryKeyType<InstanceType<T>>): Promise<any> {
    try {
      return await this.get(primaryKey);
    } catch (err) {
      if (err instanceof ModelNotFoundError) return undefined;
      throw err;
    }
  }

  abstract create(data: Helpers<InstanceType<T>>, save?: boolean): Promise<InstanceType<T>>;
  abstract patch<K extends PropertyPaths<InstanceType<T>>>(
    primaryKey: PK<InstanceType<T>, InstanceType<T>[typeof WEBDA_PRIMARY_KEY][number]>,
    data: Partial<InstanceType<T>>,
    _conditionField?: K | null,
    _condition?: any
  ): Promise<void>;
  abstract update<K extends PropertyPaths<InstanceType<T>>>(
    data: Helpers<InstanceType<T>>,
    conditionField?: K | null,
    condition?: PropertyPathType<InstanceType<T>, K>
  ): Promise<void>;
  abstract delete<K extends PropertyPaths<InstanceType<T>>>(
    uuid: PrimaryKeyType<InstanceType<T>>,
    conditionField?: K | null,
    condition?: PropertyPathType<InstanceType<T>, K> | JSONed<PropertyPathType<InstanceType<T>, K>>
  ): Promise<void>;
  abstract exists(uuid: PrimaryKeyType<InstanceType<T>>): Promise<boolean>;

  /** @override */
  on<K extends keyof InstanceType<T>[typeof WEBDA_EVENTS]>(
    event: K,
    listener: (data: InstanceType<T>[typeof WEBDA_EVENTS][K]) => void
  ): void {
    if (!this.events.has(event)) {
      this.events.set(event, new Set());
    }
    this.events.get(event)!.add(listener as any);
  }

  /** @override */
  once<K extends keyof InstanceType<T>[typeof WEBDA_EVENTS]>(
    event: K,
    listener: (data: InstanceType<T>[typeof WEBDA_EVENTS][K]) => void
  ): void {
    const wrapper = (d: any) => {
      listener(d);
      this.off(event, wrapper as any);
    };
    this.on(event, wrapper as any);
  }

  /** @override */
  off<K extends keyof InstanceType<T>[typeof WEBDA_EVENTS]>(
    event: K,
    listener: (data: InstanceType<T>[typeof WEBDA_EVENTS][K]) => void
  ): void {
    this.events.get(event)?.delete(listener as any);
  }

  /**
   * Max-listeners hint kept for Node `EventEmitter` API compatibility. Not
   * enforced — repositories use an unbounded `Set` per event.
   */
  protected maxListeners = 100;

  /**
   * EventEmitter-compatibility alias for {@link off}. Consumers that treat a
   * repository as a Node `EventEmitter` (e.g. `@webda/runtime` `EventIterator`)
   * call `removeListener`.
   * @param event - the event name
   * @param listener - the listener to remove
   */
  removeListener<K extends keyof InstanceType<T>[typeof WEBDA_EVENTS]>(
    event: K,
    listener: (data: InstanceType<T>[typeof WEBDA_EVENTS][K]) => void
  ): void {
    this.off(event, listener);
  }

  /**
   * EventEmitter-compatibility shim. Returns the max-listeners hint.
   * @returns the current max-listeners hint
   */
  getMaxListeners(): number {
    return this.maxListeners;
  }

  /**
   * EventEmitter-compatibility shim. Records the max-listeners hint (no enforcement).
   * @param n - the new hint value
   * @returns this for chaining
   */
  setMaxListeners(n: number): this {
    this.maxListeners = n;
    return this;
  }

  /**
   * Emit an event to all registered listeners and await their completion.
   * @param event - The event name to emit
   * @param data - The event payload
   */
  async emit<K extends keyof InstanceType<T>[typeof WEBDA_EVENTS]>(
    event: K,
    data: InstanceType<T>[typeof WEBDA_EVENTS][K]
  ): Promise<void> {
    if (!this.events.has(event)) {
      return;
    }
    await Promise.all([...this.events.get(event)!].map(fn => fn(data)));
  }
}
