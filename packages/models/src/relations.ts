import { FilterAttributes, ArrayElement, encodePrimaryKey } from "@webda/utils";
import {
  isStorable,
  PrimaryKeyType,
  Storable,
  PrimaryKey,
  PrimaryKeyEquals,
  AttributesArgument,
  PrimaryKeyAttributes,
  WEBDA_PRIMARY_KEY,
  ModelClass
} from "./storable.js";
import type {
  JSONed,
  Helpers,
  PropertyPaths,
  PropertyPathType,
  NumericPropertyPaths,
  PathPatch,
  ReadOnly
} from "./types.js";
import { forUpdate, markLoaded } from "./tracking.js";
import type { Repository } from "./repositories/repository.js";
import { useRepository } from "./repositories/hooks.js";
import { groupedGet } from "./repositories/groupedreads.js";
import { ModelNotFoundError } from "./errors.js";
import {
  forgetLoaded,
  type HydrateOptions,
  type HydratePath,
  linkToken,
  type LinkTarget,
  loadedOf,
  RelationTargets,
  resolveLink
} from "./hydrate.js";
import * as WebdaQL from "@webda/ql";
import type { QueryParameters, WebdaQLString } from "@webda/ql";

/** Symbol key holding the parent Storable of a relation. */
//export const RelationParent = Symbol("RelationParent");
/** Symbol key holding the primary key value of a relation target. */
export const RelationKey = Symbol("RelationKey");
/** Symbol key holding the repository used to resolve a relation. */
export const RelationRepository = Symbol("RelationRepository");
/** Symbol key identifying the role of a relation (Link, Related, Links, CustomLinks). */
export const RelationRole = Symbol("RelationRole");
/** Symbol key holding custom data on a ModelRefCustom. */
export const RelationData = Symbol("RelationData");
/** Symbol key holding the model. */
export const RelationModel = Symbol("RelationModel");
/** Symbol key holding the type of custom attributes on a ModelLinksArray. */
export const RelationAttributes = Symbol("RelationAttributes");
/** Symbol key holding the identity under which a link keeps the model that was loaded for it. */
export const RelationLoaded = Symbol("RelationLoaded");
/**
 * Assign non symbol properties from source to target
 * @param target - the destination object
 * @param source - the source object
 */
export function assignNonSymbols(target: any, source: any) {
  Object.keys(source).forEach(key => {
    target[key] = source[key];
  });
}

/**
 * Whether a link points to something: `0` and `false` are keys a repository accepts
 * @param key - the key of the link
 * @returns false for a key that was never set, or emptied
 */
function hasKey<K>(key: K | undefined | null): key is K {
  return key !== undefined && key !== null && key !== "";
}

/**
 * Answer `null` for an object that does not exist
 * @param read - the read of the object
 * @returns the object, or null when the read fails on a `ModelNotFoundError`
 */
async function nullIfNotFound<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (err) {
    if (err instanceof ModelNotFoundError) {
      return null;
    }
    throw err;
  }
}

/**
 * The kinds of link, as the model metadata records them, that store a list of keys
 */
const LIST_LINKS = ["LINKS_SIMPLE_ARRAY", "LINKS_ARRAY"];

/**
 * A reference to a model
 */
export class ModelRef<T extends Storable> {
  // [RelationParent]?: Storable;
  /**
   * [relation key]
   */
  [RelationKey]?: PrimaryKeyType<T>;
  /**
   * [relation repository]
   */
  [RelationRepository]?: Repository<ModelClass<T>>;
  /**
   * [relation loaded]
   */
  readonly [RelationLoaded]: symbol = linkToken();

  /**
   * Create a new model reference
   * @param key - Primary key of the referenced model
   * @param repository - Repository to resolve the reference against
   * @param parent - Parent storable that owns this reference
   */
  constructor(key: PrimaryKeyType<T>, repository?: Repository<ModelClass<T>>, parent?: Storable) {
    // this[RelationParent] = parent;
    this[RelationKey] = key;
    this[RelationRepository] = repository;
  }

  /**
   * Get the repository and ensure it's initialized
   * @returns the repository instance
   */
  protected getRepository(): Repository<ModelClass<T>> {
    if (!this[RelationRepository]) {
      throw new Error("Relation repository is not initialized");
    }
    return this[RelationRepository];
  }

  /**
   * Get the primary key and ensure it's initialized
   * @returns the primary key value
   */
  protected getKey(): PrimaryKeyType<T> {
    return this.getPrimaryKey();
  }

  /**
   * Get the model
   * @returns the primary key value
   */
  getPrimaryKey(): PrimaryKeyType<T> {
    if (!hasKey(this[RelationKey])) {
      throw new Error("Relation key is not initialized");
    }
    return this[RelationKey];
  }

  /**
   * Serialize the reference to its primary key value
   * @returns the primary key value
   */
  toJSON(): PrimaryKeyType<T> {
    return this.getKey();
  }

  /**
   * Set the attribute of the model
   * @param attribute - the attribute path to set
   * @param value - the new attribute value
   * @returns a promise resolving when complete
   */
  setAttribute<A extends PropertyPaths<T>>(attribute: A, value: JSONed<PropertyPathType<T, A>>): Promise<void> {
    return this.getRepository().setAttribute(this.getKey(), attribute, value as any);
  }

  /**
   * Patch the model, without loading it
   *
   * A key is an attribute or a nested path (`"settings.theme"`): a path writes the value it names and leaves what is
   * around it, in every store. `undefined` removes the key.
   * @param data - the values to write, by attribute or path
   * @param conditionField - optional field for optimistic locking
   * @param condition - expected value for the condition field
   * @returns a promise resolving when complete
   */
  patch<A extends PropertyPaths<T>>(
    data: Partial<Omit<T, PrimaryKeyAttributes<T>>>,
    conditionField?: A,
    condition?: PropertyPathType<T, A>
  ): Promise<void>;
  /**
   * Patch attributes and nested paths of the model, without loading it
   * @param data - the values to write, by attribute or path
   * @param conditionField - optional field for optimistic locking
   * @param condition - expected value for the condition field
   * @returns a promise resolving when complete
   */
  patch<A extends PropertyPaths<T>>(
    data: Partial<Omit<T, PrimaryKeyAttributes<T>>> & PathPatch<T>,
    conditionField?: A,
    condition?: PropertyPathType<T, A>
  ): Promise<void>;
  /**
   * Patch attributes and nested paths of the model, without loading it
   * @param data - the values to write, by attribute or path
   * @param conditionField - optional field for optimistic locking
   * @param condition - expected value for the condition field
   * @returns a promise resolving when complete
   */
  patch(data: any, conditionField?: any, condition?: any): Promise<void> {
    return this.getRepository().patch(this.getKey(), data, conditionField, condition);
  }

  /**
   * Fully replace the model data (except primary key fields)
   * @param data - Complete model data excluding primary key
   * @param conditionField - Optional field for optimistic locking
   * @param condition - Expected value for the condition field
   * @returns a promise resolving when complete
   */
  update<A extends PropertyPaths<T>>(
    data: Omit<Helpers<T>, PrimaryKeyAttributes<T>>,
    conditionField?: A,
    condition?: PropertyPathType<T, A>
  ): Promise<void> {
    return this.getRepository().update(
      { ...data, ...this.getRepository().getPrimaryKey(this.getKey(), true) } as Helpers<T>,
      conditionField,
      condition
    );
  }

  /**
   * Get the model referenced by the key, to read it
   *
   * The model is read-only: its attributes cannot be assigned and it has no `save()`. Its `forUpdate()` gives its
   * editable form, see {@link getForUpdate}.
   *
   * An item of a list of links that was hydrated answers with what was loaded, without reading the store.
   * Otherwise the references and links of one model read in the same tick are read with one `getMany` of its repository.
   * @param options - `hydrate` loads links of the model with it
   * @returns the resolved model instance
   */
  get<P extends HydratePath<T>>(options?: HydrateOptions<T, P>): Promise<ReadOnly<T>> {
    const repository = this.getRepository();
    const key = this.getKey();
    return resolveLink(this[RelationLoaded], key, () => groupedGet(repository, key) as Promise<T>, options).then(
      markLoaded
    ) as Promise<unknown> as Promise<ReadOnly<T>>;
  }

  /**
   * Get the model referenced by the key, to change it
   *
   * What is changed through the model is recorded, by path: its `save()` writes these paths and nothing else, so what
   * another request wrote elsewhere in the object meanwhile stays.
   * @returns the editable form of the resolved model instance
   */
  getForUpdate(): Promise<T> {
    return this.getRepository()
      .get(this.getKey())
      .then(object => forUpdate(markLoaded(object) as T));
  }

  /**
   * The model loaded for this reference by the `hydrate` option, without reading the store
   * @returns the model, or null when it does not exist
   * @throws when the reference was not hydrated
   * @SchemaIgnore
   */
  get loaded(): T | null {
    return loadedOf<T>(this[RelationLoaded]);
  }

  /**
   * An item of a list of links exposes its own data as properties, and that data may have a `loaded` field
   */
  set loaded(value: any) {
    Object.defineProperty(this, "loaded", { value, writable: true, enumerable: true, configurable: true });
  }

  /**
   * The target of this reference, for the `hydrate` option
   * @returns the target
   */
  [RelationTargets](): LinkTarget[] {
    return [{ token: this[RelationLoaded], key: this[RelationKey], repository: () => this.getRepository() }];
  }

  /**
   * Get the model referenced by the key, or `null` when it does not exist
   *
   * `get()` rejects with a `ModelNotFoundError` on a missing key: use this one when a missing object is an
   * expected case (create on first use, optional parent). It reads the object once, where `exists()` then
   * `get()` reads it twice. Any other failure is still thrown.
   * @param options - `hydrate` loads links of the model with it
   * @returns the resolved model instance, or null
   */
  getOrNull<P extends HydratePath<T>>(options?: HydrateOptions<T, P>): Promise<ReadOnly<T> | null> {
    return nullIfNotFound(this.get(options));
  }

  /**
   * Delete the model
   *
   * If a condition is specified, it will be used to check if the model can be deleted
   *
   * @param conditionField - optional field for optimistic locking
   * @param condition - expected value for the condition field
   * @returns a promise resolving when complete
   */
  delete<A extends PropertyPaths<T>>(
    conditionField?: A,
    condition?: PropertyPathType<T, A> | JSONed<PropertyPathType<T, A>>
  ): Promise<void> {
    return this.getRepository().delete(this.getKey(), conditionField, condition);
  }

  /**
   * Check if the model exists in the repository
   * @returns true if the model exists
   */
  exists(): Promise<boolean> {
    return this.getRepository().exists(this.getKey());
  }

  /**
   * Increment the attributes of the model
   * @param info The attributes to increment
   * @param conditionField - optional field for optimistic locking
   * @param condition - expected value for the condition field
   * @returns a promise resolving when complete
   */
  incrementAttributes(
    info:
      | (NumericPropertyPaths<T> | { property: NumericPropertyPaths<T>; value?: number })[]
      | Record<NumericPropertyPaths<T>, number>,
    conditionField?: PropertyPaths<T>,
    condition?: PropertyPathType<T, PropertyPaths<T>>
  ): Promise<void | Record<string, number>> {
    return this.getRepository().incrementAttributes(this.getKey(), info, conditionField, condition);
  }
  /**
   * Add an item to a collection
   * @param collection - the collection field name
   * @param item - the item to add or update
   * @param index - optional position to insert at
   * @param itemWriteConditionField - optional field for item write condition
   * @param itemWriteCondition - expected value for the item write condition
   * @returns a promise resolving when complete
   */
  upsertItemToCollection<K extends Extract<PropertyPaths<T, any[]>, keyof T>, L extends keyof ArrayElement<T[K]>>(
    collection: K,
    item: ArrayElement<T[K]> | JSONed<ArrayElement<T[K]>>,
    index?: number,
    itemWriteConditionField?: ArrayElement<T[K]> extends object ? L : never,
    itemWriteCondition?: ArrayElement<T[K]> extends object ? ArrayElement<T[K]>[L] : ArrayElement<T[K]> | null
  ): Promise<void> {
    return this.getRepository().upsertItemToCollection(
      this.getKey(),
      collection,
      item,
      index,
      itemWriteConditionField,
      itemWriteCondition
    );
  }

  /**
   * Remove an item from a collection
   * @param collection - the collection field name
   * @param index - the position to remove from
   * @param itemWriteConditionField - optional field for item write condition
   * @param itemWriteCondition - expected value for the item write condition
   * @returns a promise resolving when complete
   */
  deleteItemFromCollection<K extends Extract<PropertyPaths<T, any[]>, keyof T>, L extends keyof ArrayElement<T[K]>>(
    collection: K,
    index: number,
    itemWriteConditionField?: L,
    itemWriteCondition?: ArrayElement<T[K]>[L]
  ): Promise<void> {
    return this.getRepository().deleteItemFromCollection(
      this.getKey(),
      collection,
      index,
      itemWriteConditionField,
      itemWriteCondition
    );
  }

  /**
   * Remove an attribute from the model
   * @param attribute - the attribute to remove
   * @param conditionField - optional field for optimistic locking
   * @param condition - expected value for the condition field
   * @returns a promise resolving when complete
   */
  removeAttribute<A extends PropertyPaths<T>>(
    attribute: Exclude<PropertyPaths<T>, PrimaryKeyAttributes<T>>,
    conditionField?: A,
    condition?: PropertyPathType<T, A>
  ): Promise<void> {
    return this.getRepository().removeAttribute(this.getKey(), attribute, conditionField, condition);
  }
  /**
   * Increment only one attribute of the model
   * @param property - the numeric property to increment
   * @param value - the increment amount
   * @param conditionField - optional field for optimistic locking
   * @param condition - expected value for the condition field
   * @returns a promise resolving when complete
   */
  incrementAttribute(
    property: NumericPropertyPaths<T>,
    value?: number,
    conditionField?: PropertyPaths<T>,
    condition?: PropertyPathType<T, PropertyPaths<T>>
  ): Promise<void | Record<string, number>> {
    return this.incrementAttributes([{ property: property, value: value }], conditionField, condition);
  }
}

/**
 * Union of all relation property keys on a model (both ModelRelated and ModelLinker fields).
 */
export type ModelRelations<T extends object> =
  FilterAttributes<T, ModelRelated<any, any, any>> | FilterAttributes<T, ModelLinker>;

/**
 * Model reference with create and upsert methods
 */
export class ModelRefWithCreate<T extends Storable> extends ModelRef<T> {
  /**
   * Upsert a model reference
   * @param data - the model data excluding primary key
   * @returns the upserted model instance
   */
  upsert(data: Omit<JSONed<T>, T[typeof WEBDA_PRIMARY_KEY][number]>): Promise<T> {
    return this.getRepository().upsert({
      ...data,
      ...this.getRepository().getPrimaryKey(this.getKey(), true)
    });
  }
  /**
   * Create a model reference
   *
   * It will fail if the model already exists
   * @param data - the model data excluding primary key
   * @returns the created model instance
   */
  create(data: Omit<AttributesArgument<T>, T[typeof WEBDA_PRIMARY_KEY][number]>): Promise<T> {
    return this.getRepository().create({
      ...(data as any),
      ...this.getRepository().getPrimaryKey(this.getKey(), true)
    });
  }
}

/**
 * Define a 1:n relation on the current model to another model
 *
 * T is the model to link to
 * _K is the attribute in T to query
 *
 * _K is not used but is required to complete the graph
 * _K define the attribute to use to load the related objects
 *
 * In SQL if current model is TableA and T is TableB, _K is the foreign key in TableB
 *
 * TODO Deduce attribute from the ModelParent on the other side when "" is used
 */
export class ModelRelated<
  T extends Storable,
  L extends Storable,
  K extends Extract<FilterAttributes<T, ModelLinker<L>>, string> | "" = ""
> {
  /**
   * Repo source
   */
  private repoSource: Repository<any>;

  /** Create a new ModelRelated
   * @param targetClass - the target model class
   * @param object - the source object owning the relation
   * @param attribute - the attribute name linking the relation
   */
  constructor(
    targetClass: ModelClass<T>,
    private object: L,
    private attribute: K = "" as K
  ) {
    this.repoSource = useRepository(targetClass) as Repository<any>;
    const links: { attribute: string; type: string }[] = (targetClass as any).Metadata?.Relations?.links ?? [];
    this.list = links.some(link => link.attribute === attribute && LIST_LINKS.includes(link.type));
  }

  /**
   * Whether the attribute of the related model is a list of links: it then holds the key, where a single link is it
   */
  private list: boolean;

  /**
   * Build a WebdaQL query string that filters related objects by this model's primary key: the ones whose link is
   * the key, or whose list of links contains it.
   * @param query - optional additional query filter
   * @returns the constructed query string
   */
  getQuery(query: WebdaQLString<T> | string = ""): WebdaQLString<T> {
    // escape() makes keys containing quotes or backslashes round-trip through the parser
    return WebdaQL.PrependCondition(
      query as string,
      WebdaQL.escape([`${this.attribute} ${this.list ? "CONTAINS" : "="} `, ""], [String(this.object.getPrimaryKey())])
    ) as WebdaQLString<T>;
  }

  /**
   * Query the related objects
   * @param query - optional additional query filter, optionally with `?` or `:name` placeholders
   * @param params - values for the placeholders: an array for `?`, an object for `:name`
   * @returns the query results with optional continuation token
   */
  async query(
    query: WebdaQLString<T> = "" as WebdaQLString<T>,
    params?: QueryParameters
  ): Promise<{ results: ReadOnly<T>[]; continuationToken?: string }> {
    // Bind before merging the relation condition, which parses the query
    const q = this.getQuery(params === undefined ? query : WebdaQL.bind<T>(query, params));
    const found = await this.repoSource.query(q);
    found.results.forEach(markLoaded);
    return found;
  }

  /**
   * Iterate through linked objects
   * @param query - the query filter, optionally with `?` or `:name` placeholders
   * @param params - values for the placeholders: an array for `?`, an object for `:name`
   * @returns an async iterable of linked objects
   */
  async *iterate(query: WebdaQLString<T>, params?: QueryParameters): AsyncGenerator<ReadOnly<T>> {
    const q = this.getQuery(params === undefined ? query : WebdaQL.bind<T>(query, params));
    for await (const item of this.repoSource.iterate(q)) {
      yield markLoaded(item);
    }
  }

  /**
   * It is a helper and should not be serialized
   */
  toJSON(): void {
    return;
  }
}

/**
 * Marker interface for relation properties.
 *
 * All relation types (ModelLink, ModelLinksSimpleArray, ModelLinksArray) implement this
 * so they can be detected and filtered at the type level.
 *
 * @typeParam T - The target Storable type
 * @typeParam K - The relation role identifier
 */
export interface ModelLinker<T extends Storable = any, K extends "Link" | "Related" | "Links" | "CustomLinks" = any> {
  /**
   * [relation role]
   */
  readonly [RelationRole]: K;
}
/**
 * Define a link to n:1 or 1:1 relation on the current model to another model
 *
 * T is the model to link to
 *
 * This is expected to be the symetric of ModelRelated or ModelLink in a 1:1 relation
 *
 * Deleting the target does nothing to the model unless the attribute declares `@OnDelete <POLICY>`
 *
 * ```
 * class Album extends Model {
 *  artist: ModelLink<Artist>;
 * }
 * ```
 */
export class ModelLink<T extends Storable> implements ModelLinker {
  /**
   * [relation role]
   */
  readonly [RelationRole]: "Link" = "Link" as const;
  /**
   * [relation key]
   */
  protected [RelationKey]: PrimaryKeyType<T>;
  /**
   * [relation model]
   */
  readonly [RelationModel]: ModelClass<T>;
  /**
   * [relation loaded]
   */
  readonly [RelationLoaded]: symbol = linkToken();

  /** Create a new ModelLink
   * @param model - the model class to link to
   */
  constructor(
    /**
     * The repository of the object to link
     */
    model: ModelClass<T>
  ) {
    this[RelationModel] = model;
  }

  /**
   * Resolve the link and fetch the target model from the repository
   *
   * A link that was hydrated answers with what was loaded, without reading the store, until it is set again.
   * Otherwise the links and references of one model read in the same tick are read with one `getMany` of its repository.
   * @param options - `hydrate` loads links of the target with it
   * @returns the linked model instance
   */
  async get<P extends HydratePath<T>>(options?: HydrateOptions<T, P>): Promise<ReadOnly<T>> {
    const key = this[RelationKey];
    if (!hasKey(key)) {
      throw new Error("Relation key is not initialized");
    }
    return markLoaded(
      await resolveLink(
        this[RelationLoaded],
        key,
        async () => (await groupedGet(useRepository(this[RelationModel]), key)) as T,
        options
      )
    ) as unknown as ReadOnly<T>;
  }

  /**
   * Resolve the link, or `null` when it points to nothing or to an object that does not exist
   *
   * `get()` rejects in both cases. Any other failure is still thrown.
   * @param options - `hydrate` loads links of the target with it
   * @returns the linked model instance, or null
   */
  async getOrNull<P extends HydratePath<T>>(options?: HydrateOptions<T, P>): Promise<ReadOnly<T> | null> {
    if (!hasKey(this[RelationKey])) {
      return null;
    }
    return nullIfNotFound(this.get(options));
  }

  /**
   * The model loaded for this link by the `hydrate` option, without reading the store
   * @returns the linked model instance, or null when the link points to nothing or to an object that does not exist
   * @throws when the link was not hydrated, or was set since
   * @SchemaIgnore
   */
  get loaded(): T | null {
    return loadedOf<T>(this[RelationLoaded]);
  }

  /**
   * The target of this link, for the `hydrate` option
   * @returns the target
   */
  [RelationTargets](): LinkTarget[] {
    return [
      { token: this[RelationLoaded], key: this[RelationKey], repository: () => useRepository(this[RelationModel]) }
    ];
  }

  /**
   * Update the link to point to a different target
   * @param id - New target: a primary key, model instance, or string UID
   * @returns this link instance
   * @WebdaAutoSetter
   */
  set(id: PrimaryKeyType<T> | T | string): this {
    forgetLoaded(this[RelationLoaded]);
    this[RelationKey] = isStorable(id)
      ? id.getPrimaryKey()
      : typeof id === "string"
        ? useRepository(this[RelationModel]).parseUID(id)
        : id;
    return this;
  }

  /**
   * Return the string representation of the linked key
   * @returns the string representation
   */
  toString(): string {
    if (!hasKey(this[RelationKey])) {
      throw new Error("Relation key is not initialized");
    }
    return this[RelationKey].toString();
  }

  /**
   * Serialize the link to its primary key value
   * @returns the primary key value
   */
  toJSON(): PrimaryKeyType<T> {
    if (!hasKey(this[RelationKey])) {
      throw new Error("Relation key is not initialized");
    }
    return this[RelationKey];
  }

  /**
   * Get the primary key of the linked model
   * @returns the primary key value
   */
  getPrimaryKey(): PrimaryKeyType<T> {
    if (!hasKey(this[RelationKey])) {
      throw new Error("Relation key is not initialized");
    }
    return this[RelationKey];
  }
}

/**
 * What happens to the dependents of a model when it is deleted
 *
 * Declared on the relation with the `@OnDelete <POLICY>` JSDoc tag (`@CascadeDelete` is a synonym of
 * `@OnDelete CASCADE`), defaulted from the relation kind otherwise:
 *
 * | Policy | Effect when the target of the relation is deleted |
 * |---|---|
 * | `CASCADE` | Delete every dependent, through the repository so its own events fire and it cascades in turn |
 * | `RESTRICT` | Refuse the delete with a `409 Conflict` while a dependent exists |
 * | `SET_NULL` | Remove the attribute of each dependent (a single link) or the item (a link array) |
 * | `NONE` | Do nothing |
 *
 * | Relation | Default |
 * |---|---|
 * | `ModelParent` / `BelongTo` | `CASCADE` (`SET_NULL` is refused: a parent is mandatory) |
 * | `ModelLink` / `RelateTo` / `ManyToOne` / `OneToOne` | `NONE` |
 * | `ModelLinksSimpleArray` / `ModelLinksArray` / `ManyToMany` | `NONE` |
 * | `Contains` (declared on the owner) | `CASCADE`: deleting the owner deletes the listed models |
 *
 * The `RelationIntegrity` service of `@webda/core` applies the policies, on the repository `Delete` / `Deleted`
 * events: `Repository.deleteMany` emits none, so it never cascades.
 *
 * ```ts
 * class Comment extends UuidModel {
 *   post: BelongTo<Post>; // CASCADE
 *   /** @OnDelete RESTRICT *\/
 *   author: ManyToOne<User>; // a user with comments cannot be deleted
 *   /** @OnDelete SET_NULL *\/
 *   reviewer: RelateTo<User>;
 * }
 * ```
 */
export type DeletePolicy = "CASCADE" | "RESTRICT" | "SET_NULL" | "NONE";

/**
 * Define the parent of the model
 *
 * Deleting the parent deletes the model (`CASCADE`) unless the attribute declares `@OnDelete RESTRICT` or
 * `@OnDelete NONE`
 */
export type ModelParent<T extends Storable> = ModelLink<T>;

/**
 * Link to a collection of objects
 *
 * Uses composition instead of extending Array for better maintainability,
 * performance, and type safety.
 *
 * This allows to do a n:m or 1:n relation between two models
 *
 * It does not require to have a symetric relation on the other side
 * The array contains uuid of the linked objects
 */
export class ModelLinksSimpleArray<T extends Storable> implements ModelLinker {
  /**
   * [relation role]
   */
  [RelationRole]: "Links" = "Links" as const;
  /**
   * [relation attributes]
   */
  [RelationAttributes]: object;
  /**
   * [relation repository]
   */
  protected [RelationRepository]: Repository<ModelClass<T>>;

  // COMPOSITION: Internal array instead of extending Array
  /**
   * Items
   */
  private items: ModelRef<T>[] = [];

  /** Create a new ModelLinksSimpleArray
   * @param model - the model class for linked items
   * @param content - initial array of primary keys
   * @param parentObject - optional parent object owning this relation
   */
  constructor(model: ModelClass<T>, content: PrimaryKeyType<T>[] = [], parentObject?: T) {
    this[RelationRepository] = useRepository(model);
    // Initialize internal array
    this.items = content.map(c => this.getModelRef(c));

    // Return a Proxy to support indexed access like an array
    return new Proxy(this, {
      /**
       * Perform get
       * @param target - the target
       * @param prop - the prop
       * @returns the result
       */
      get(target, prop) {
        // Handle numeric indices
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          return target.items[parseInt(prop, 10)];
        }
        // Handle all other properties normally
        return (target as any)[prop];
      },
      /**
       * Perform set
       * @param target - the target
       * @param prop - the prop
       * @param value - the value
       * @returns the result
       */
      set(target, prop, value) {
        // Handle numeric indices
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          target.items[parseInt(prop, 10)] = value;
          return true;
        }
        // Handle all other properties normally
        (target as any)[prop] = value;
        return true;
      }
    });
  }

  /**
   * Add items to the end of the collection
   * @param items - items to add
   * @returns the new collection length
   */
  push(...items: (string | PrimaryKeyType<T> | ModelRef<T> | T)[]): number {
    const result = this.items.push(...items.map(i => this.getModelRef(i)));
    this.setDirty();
    return result;
  }

  /**
   * Add items to the beginning of the collection
   * @param items - items to prepend
   * @returns the new collection length
   */
  unshift(...items: (string | PrimaryKeyType<T> | ModelRef<T> | T)[]): number {
    const result = this.items.unshift(...items.map(i => this.getModelRef(i)));
    this.setDirty();
    return result;
  }

  /**
   * Remove and return the last item
   * @returns the removed item, or undefined
   */
  pop(): ModelRef<T> | undefined {
    const result = this.items.pop();
    if (result !== undefined) {
      this.setDirty();
    }
    return result;
  }

  /**
   * Remove and return the first item
   * @returns the removed item, or undefined
   */
  shift(): ModelRef<T> | undefined {
    const result = this.items.shift();
    if (result !== undefined) {
      this.setDirty();
    }
    return result;
  }

  /**
   * Remove/add items at specified index
   * @param start - the start index
   * @param deleteCount - number of items to remove
   * @param rest - items to insert
   * @returns the removed items
   */
  splice(
    start: number,
    deleteCount?: number,
    ...rest: (string | PrimaryKeyType<T> | ModelRef<T> | T)[]
  ): ModelRef<T>[] {
    const result = this.items.splice(start, deleteCount as number, ...rest.map(i => this.getModelRef(i)));
    if (result.length > 0 || rest.length > 0) {
      this.setDirty();
    }
    return result;
  }

  /**
   * Add a model to the collection
   * @param model - the model to add
   * @deprecated use push instead
   */
  add(model: string | PrimaryKeyType<T> | ModelRef<T> | T) {
    this.push(model);
  }

  /**
   * Set the collection to a new set of items
   * @param items - the new items to set
   * @WebdaAutoSetter
   */
  set(items?: (string | PrimaryKeyType<T> | ModelRef<T> | T)[]): void {
    this.items = items?.map(i => this.getModelRef(i)) || [];
    this.setDirty();
  }

  /**
   * Remove item by reference or primary key
   * @param model - the item to remove
   * @returns true if the item was found and removed
   */
  remove(model: string | ModelRef<T> | PrimaryKeyType<T> | T): boolean {
    const uuid = this.getModelRef(model).getPrimaryKey().toString();
    const index = this.items.findIndex(m => m.getPrimaryKey().toString() === uuid);
    if (index >= 0) {
      this.items.splice(index, 1);
      this.setDirty();
      return true;
    }
    return false;
  }

  /**
   * Get the number of items
   * @returns the item count
   */
  get length(): number {
    return this.items.length;
  }

  /**
   * Get item at index
   * @param index - the array index
   * @returns the item, or undefined
   */
  at(index: number): ModelRef<T> | undefined {
    return this.items[index];
  }

  /**
   * Find item by predicate
   * @param predicate - the search predicate
   * @returns the found item, or undefined
   */
  find(predicate: (item: ModelRef<T>, index: number, array: ModelRef<T>[]) => boolean): ModelRef<T> | undefined {
    return this.items.find(predicate);
  }

  /**
   * Find index by predicate
   * @param predicate - the search predicate
   * @returns the index, or -1
   */
  findIndex(predicate: (item: ModelRef<T>, index: number, array: ModelRef<T>[]) => boolean): number {
    return this.items.findIndex(predicate);
  }

  /**
   * Map over items (does NOT mutate)
   * @param callback - the mapping function
   * @returns the mapped array
   */
  map<U>(callback: (item: ModelRef<T>, index: number, array: ModelRef<T>[]) => U): U[] {
    return this.items.map(callback);
  }

  /**
   * Filter items (does NOT mutate)
   * @param predicate - the filter predicate
   * @returns the filtered items
   */
  filter(predicate: (item: ModelRef<T>, index: number, array: ModelRef<T>[]) => boolean): ModelRef<T>[] {
    return this.items.filter(predicate);
  }

  /**
   * Execute callback for each item
   * @param callback - the function to execute for each item
   */
  forEach(callback: (item: ModelRef<T>, index: number, array: ModelRef<T>[]) => void): void {
    this.items.forEach(callback);
  }

  /**
   * Check if any item matches predicate
   * @param predicate - the test predicate
   * @returns true if any item matches
   */
  some(predicate: (item: ModelRef<T>, index: number, array: ModelRef<T>[]) => boolean): boolean {
    return this.items.some(predicate);
  }

  /**
   * Check if all items match predicate
   * @param predicate - the test predicate
   * @returns true if all items match
   */
  every(predicate: (item: ModelRef<T>, index: number, array: ModelRef<T>[]) => boolean): boolean {
    return this.items.every(predicate);
  }

  /**
   * Convert to JSON
   * @returns array of primary key values
   */
  toJSON(): PrimaryKeyType<T>[] {
    return this.items.map(m => m.getPrimaryKey());
  }

  /**
   * The targets of the items, for the `hydrate` option
   * @returns the targets
   */
  [RelationTargets](): LinkTarget[] {
    return this.items.flatMap(item => item[RelationTargets]());
  }

  /**
   * Make the collection iterable (for...of loops)
   * @returns an iterator over the items
   */
  [Symbol.iterator](): Iterator<ModelRef<T>> {
    return this.items[Symbol.iterator]();
  }

  /**
   * Support indexed access like an array
   */
  [index: number]: ModelRef<T>;

  /**
   * Convert any accepted input (string, key, ref, or model) into a ModelRef
   * @param model - the input to convert
   * @returns the model reference
   */
  protected getModelRef(model: string | PrimaryKeyType<T> | ModelRef<T> | T): ModelRef<T> {
    let modelRef: ModelRef<T>;
    if (typeof model === "string") {
      modelRef = new ModelRef<T>(this[RelationRepository].parseUID(model), this[RelationRepository]);
    } else if (model instanceof ModelRef) {
      modelRef = model;
    } else if (isStorable(model)) {
      modelRef = new ModelRef<T>(model.getPrimaryKey(), this[RelationRepository]);
    } else {
      modelRef = new ModelRef<T>(model, this[RelationRepository]);
    }
    return modelRef;
  }

  /**
   * Mark the parent model's property for this collection as dirty
   */
  protected setDirty(): void {
    // The editable form of the model that holds the links compares them when it is saved
  }
}

/**
 * A ModelRef augmented with custom properties K, exposing them both at runtime and in JSON, next to the primary key
 * of the object it links to.
 */
type ModelRefCustomProperties<T extends Storable, K extends object> = ModelRef<T> & {
  [key in keyof K]: K[key];
} & Pick<T, T[typeof WEBDA_PRIMARY_KEY][number]> & {
    toJSON(): JSONed<K> & PrimaryKey<T>;
  };

/**
 * ModelRef with custom properties
 *
 * This is used to define a link to a collection of objects with additional data
 *
 * It does not require to have a symetric relation on the other side
 * The array contains uuid of the linked objects and additional properties defined as K
 *
 * Sample usage:
 * ```typescript
 * class MyModel extends AbstractCoreModel {
 *   _links: ModelLinksArray<OtherModel, { custom: string }>;
 * }
 * ```
 */
class ModelRefCustom<T extends Storable, K> extends ModelRef<T> {
  /**
   * [relation data]
   */
  protected [RelationData]: K;

  /** Create a new ModelRefCustom
   * @param key - the primary key of the referenced object
   * @param repo - the repository managing the referenced model
   * @param data - custom data associated with this reference
   * @param parent - optional parent storable
   */
  constructor(key: PrimaryKeyType<T>, repo: Repository<ModelClass<T>>, data: K, parent?: Storable) {
    super(key, repo, parent);
    this[RelationData] = data;
    assignNonSymbols(this, data);
    // We might want to explore moving data in sub-classes
  }

  /**
   * Override toJSON to include custom properties along with primary key
   * @returns the relation data
   */
  toJSON(): any {
    const data = this[RelationData];
    if (data === null || typeof data !== "object") {
      return data;
    }
    // The properties, copied from the data at construction (the primary key with them), are what the application
    // reads and changes: the data would be the values the reference was built with
    return Object.fromEntries(Object.entries(this));
  }
}

/**
 * Link to a collection of objects including some additional data
 *
 * Uses composition instead of extending Array for better maintainability,
 * performance, and type safety. Provides array-like interface through
 * explicit methods and iterators.
 *
 * It does not require to have a symetric relation on the other side
 * The array contains uuid of the linked objects and additional properties defined as K
 *
 * Sample usage:
 * ```typescript
 * class MyModel extends AbstractCoreModel {
 *   _links: ModelLinksArray<OtherModel, { custom: string }>;
 * }
 * ```
 */
export class ModelLinksArray<T extends Storable, K extends object> implements ModelLinker {
  /**
   * [relation role]
   */
  [RelationRole]: "CustomLinks" = "CustomLinks" as const;
  //[RelationParent]: T;
  /**
   * [relation attributes]
   */
  [RelationAttributes]: K;

  // COMPOSITION: Internal array instead of extending Array
  /**
   * Items
   */
  private items: ModelRefCustomProperties<T, K>[] = [];

  /** Create a new ModelLinksCustomArray
   * @param repo - the repository for the linked model
   * @param content - initial array of primary keys with custom data
   */
  constructor(
    protected repo: Repository<ModelClass<T>>,
    content: (PrimaryKey<T> & K)[] = []
    //parentObject?: T
  ) {
    //this[RelationParent] = parentObject!;
    // Initialize internal array
    this.items = content.map(
      c => <ModelRefCustomProperties<T, K>>(<unknown>new ModelRefCustom<T, K>(repo.getPrimaryKey(c), repo, c))
    );

    // Return a Proxy to support indexed access like an array
    return new Proxy(this, {
      /**
       * Perform get
       * @param target - the target
       * @param prop - the prop
       * @returns the result
       */
      get(target, prop) {
        // Handle numeric indices
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          return target.items[parseInt(prop, 10)];
        }
        // Handle all other properties normally
        return (target as any)[prop];
      },
      /**
       * Perform set
       * @param target - the target
       * @param prop - the prop
       * @param value - the value
       * @returns the result
       */
      set(target, prop, value) {
        // Handle numeric indices
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          target.items[parseInt(prop, 10)] = value;
          return true;
        }
        // Handle all other properties normally
        (target as any)[prop] = value;
        return true;
      }
    });
  }

  /**
   * Add a model to the collection
   * @param model - the model to add
   * @deprecated use push instead
   */
  add(model: JSONed<ModelRefCustomProperties<T, K>>) {
    this.push(new ModelRefCustom<T, K>(this.repo.getPrimaryKey(model), this.repo, model as any) as any);
  }

  /**
   * Add items to the end of the collection
   * @param items - items to add
   * @returns the new collection length
   */
  push(...items: (ModelRefCustomProperties<T, K> | JSONed<ModelRefCustomProperties<T, K>>)[]): number {
    const result = this.items.push(...items.map(i => this.getModelRef(i)));
    this.setDirty();
    return result;
  }

  /**
   * Remove and return the last item
   * @returns the removed item, or undefined
   */
  pop(): ModelRefCustomProperties<T, K> | undefined {
    const result = this.items.pop();
    if (result !== undefined) {
      this.setDirty();
    }
    return result;
  }

  /**
   * Remove and return the first item
   * @returns the removed item, or undefined
   */
  shift(): ModelRefCustomProperties<T, K> | undefined {
    const result = this.items.shift();
    if (result !== undefined) {
      this.setDirty();
    }
    return result;
  }

  /**
   * Add items to the beginning of the collection
   * @param items - items to prepend
   * @returns the new collection length
   */
  unshift(...items: (ModelRefCustomProperties<T, K> | JSONed<ModelRefCustomProperties<T, K>>)[]): number {
    const result = this.items.unshift(...items.map(i => this.getModelRef(i)));
    this.setDirty();
    return result;
  }

  /**
   * Remove/add items at specified index
   * @param start - the start index
   * @param deleteCount - number of items to remove
   * @param rest - items to insert
   * @returns the removed items
   */
  splice(
    start: number,
    deleteCount?: number,
    ...rest: (ModelRefCustomProperties<T, K> | JSONed<ModelRefCustomProperties<T, K>>)[]
  ): ModelRefCustomProperties<T, K>[] {
    const result = this.items.splice(start, deleteCount as number, ...rest.map(i => this.getModelRef(i)));
    if (result.length > 0 || rest.length > 0) {
      this.setDirty();
    }
    return result;
  }

  /**
   * Remove item by reference or primary key
   * @param model - the item to remove
   * @returns true if found and removed
   */
  remove(model: ModelRefCustomProperties<T, K> | PrimaryKeyType<T> | T): boolean {
    const uuid = typeof (model as any)["getPrimaryKey"] === "function" ? (model as any)["getPrimaryKey"]() : model;
    const index = this.items.findIndex(m => PrimaryKeyEquals(m.getPrimaryKey(), uuid));
    if (index >= 0) {
      this.items.splice(index, 1);
      this.setDirty();
      return true;
    }
    return false;
  }

  /**
   * Get the number of items
   * @returns the item count
   */
  get length(): number {
    return this.items.length;
  }

  /**
   * Get item at index
   * @param index - the array index
   * @returns the item, or undefined
   */
  at(index: number): ModelRefCustomProperties<T, K> | undefined {
    return this.items[index];
  }

  /**
   * Find item by predicate
   * @param predicate - the search predicate
   * @returns the found item, or undefined
   */
  find(
    predicate: (item: ModelRefCustomProperties<T, K>, index: number, array: ModelRefCustomProperties<T, K>[]) => boolean
  ): ModelRefCustomProperties<T, K> | undefined {
    return this.items.find(predicate);
  }

  /**
   * Find index by predicate
   * @param predicate - the search predicate
   * @returns the index, or -1
   */
  findIndex(
    predicate: (item: ModelRefCustomProperties<T, K>, index: number, array: ModelRefCustomProperties<T, K>[]) => boolean
  ): number {
    return this.items.findIndex(predicate);
  }

  /**
   * Check if item exists in collection
   * @param search - the item to look for
   * @param fromIndex - optional start index
   * @returns true if found
   */
  includes(search: ModelRefCustomProperties<T, K>, fromIndex?: number): boolean {
    return this.items.includes(search, fromIndex);
  }

  /**
   * Map over items (does NOT mutate)
   * @param callback - the mapping function
   * @returns the mapped array
   */
  map<U>(
    callback: (item: ModelRefCustomProperties<T, K>, index: number, array: ModelRefCustomProperties<T, K>[]) => U
  ): U[] {
    return this.items.map(callback);
  }

  /**
   * Filter items (does NOT mutate)
   * @param predicate - the filter predicate
   * @returns the filtered items
   */
  filter(
    predicate: (item: ModelRefCustomProperties<T, K>, index: number, array: ModelRefCustomProperties<T, K>[]) => boolean
  ): ModelRefCustomProperties<T, K>[] {
    return this.items.filter(predicate);
  }

  /**
   * Execute callback for each item
   * @param callback - the function to execute for each item
   */
  forEach(
    callback: (item: ModelRefCustomProperties<T, K>, index: number, array: ModelRefCustomProperties<T, K>[]) => void
  ): void {
    this.items.forEach(callback);
  }

  /**
   * Check if any item matches predicate
   * @param predicate - the test predicate
   * @returns true if any item matches
   */
  some(
    predicate: (item: ModelRefCustomProperties<T, K>, index: number, array: ModelRefCustomProperties<T, K>[]) => boolean
  ): boolean {
    return this.items.some(predicate);
  }

  /**
   * Check if all items match predicate
   * @param predicate - the test predicate
   * @returns true if all items match
   */
  every(
    predicate: (item: ModelRefCustomProperties<T, K>, index: number, array: ModelRefCustomProperties<T, K>[]) => boolean
  ): boolean {
    return this.items.every(predicate);
  }

  /**
   * Convert to JSON
   * @returns array of serialized items
   */
  toJSON(): JSONed<ModelRefCustomProperties<T, K>>[] {
    return <any>this.items;
  }

  /**
   * The targets of the items, for the `hydrate` option
   * @returns the targets
   */
  [RelationTargets](): LinkTarget[] {
    return this.items.flatMap(item => item[RelationTargets]());
  }

  /**
   * Make the collection iterable (for...of loops)
   * @returns an iterator over the items
   */
  [Symbol.iterator](): Iterator<ModelRefCustomProperties<T, K>> {
    return this.items[Symbol.iterator]();
  }

  /**
   * Support indexed access like an array
   */
  [index: number]: ModelRefCustomProperties<T, K>;

  /**
   * Convert input into a ModelRefCustom, preserving custom properties
   * @param model - the input to convert
   * @returns the model reference with custom properties
   */
  protected getModelRef(
    model: ModelRefCustomProperties<T, K> | JSONed<ModelRefCustomProperties<T, K>>
  ): ModelRefCustomProperties<T, K> {
    return <any>(
      (model instanceof ModelRefCustom
        ? model
        : new ModelRefCustom<T, K>(this.repo.getPrimaryKey(model), this.repo, model as any))
    );
  }

  /**
   * Mark the parent model's property for this collection as dirty
   */
  protected setDirty(): void {
    // The editable form of the model that holds the links compares them when it is saved
  }
}

/**
 * Define a ModelRef with custom properties for map
 * Exclude the PrimaryKey from the JSON
 *
 * @deprecated
 */
export class ModelRefCustomMap<T extends Storable, K> extends ModelRefCustom<T, K> {
  /**
   * Serialize the relation data as a plain object (excluding the primary key).
   * @returns the relation data
   */
  toJSON(): any {
    return (this[RelationData] && super.toJSON()) || {};
  }
}

/**
 * What a {@link ModelsMapped} item holds for an attribute: the JSON form of a link (the key of its target, or its
 * stored data), any other value as it is
 */
export type ModelMappedValue<V> = V extends ModelLinker | ModelRef<any>
  ? V extends { toJSON: () => infer R }
    ? R
    : V
  : V extends Record<string, ModelRef<any>>
    ? { [Key in keyof V]: ModelMappedValue<V[Key]> }
    : V;

/**
 * One item of a {@link ModelsMapped}: the copied attributes of a model, and its `uuid`
 *
 * A copied link is its key, not a link: `item.employer` is `"c1"`, read the target with `Company.ref(item.employer)`.
 */
export type ModelMapped<T extends Storable, L extends keyof T> = Readonly<
  { [A in keyof Omit<Pick<T, L>, "uuid">]: ModelMappedValue<Omit<Pick<T, L>, "uuid">[A]> } & { uuid: string }
>;

/**
 * Copies of the models that link to this one: for each of them, the attributes `L` and its `uuid`
 *
 * `T` is the model that links, `K` its link to this model (a single link or a list of links) and `L` the attributes
 * to copy. The list is read-only: a relational store fills it on read, the `Mapper` service of `@webda/core` keeps it on
 * the other stores.
 * `@CascadeDelete` on the attribute deletes the mapped models with this one.
 *
 * ```ts
 * class Company extends UuidModel {
 *   staff: ModelsMapped<Member, "employer", "name" | "role">;
 * }
 * class Member extends UuidModel {
 *   name: string;
 *   role: string;
 *   employer: ModelLink<Company>;
 * }
 * company.staff; // [{ uuid: "m1", name: "Ada", role: "cto" }, ...]
 * ```
 */
export type ModelsMapped<
  T extends Storable,
  K extends Extract<FilterAttributes<T, ModelLinker>, string>,
  L extends Extract<keyof T, string>
> = readonly ModelMapped<T, L>[];

/** Alias for a many-to-one relation (foreign key link). */
export type ManyToOne<T extends Storable> = ModelLink<T>;
/**
 * Define a 1:n relation on the current model to another model
 *
 * This is an helper type that allows to query the related objects with the correct type
 *
 * T is the model to link to
 * K is the attribute in T to query (not used but required to complete the graph)
 */
export type OneToMany<
  T extends Storable,
  L extends Storable,
  K extends Extract<FilterAttributes<T, ModelLinker<L>>, string> | ""
> = ModelRelated<T, L, K>;
/** Alias for a one-to-one relation. */
export type OneToOne<T extends Storable> = ModelLink<T>;
/**
 * Alias for a many-to-many relation.
 * If K (custom properties) is provided, uses ModelLinksArray; otherwise ModelLinksSimpleArray.
 */
export type ManyToMany<T extends Storable, K extends object = object> = K extends object
  ? ModelLinksArray<T, K>
  : ModelLinksSimpleArray<T>;

/**
 * Links to several objects of a model, kept in a map by the UID of their target
 *
 * The attribute is a plain object: each entry is named by the UID of the object it links to and holds the attributes
 * of the link (`K`). An entry may repeat the key fields of its target, they have to agree with its name.
 *
 * ```typescript
 * class Order extends UuidModel {
 *   items: ModelLinksMap<Product, { quantity: number }>;
 * }
 * order.items = { [product.getUUID()]: { quantity: 2 } };
 * ```
 *
 * Deleting a target does nothing to the model unless the attribute declares `@OnDelete <POLICY>`
 */
export type ModelLinksMap<T extends Storable, K extends object = object> = {
  [uid: string]: K & Partial<Pick<T, T[typeof WEBDA_PRIMARY_KEY][number]>>;
};

/**
 * Define the parent of the model, alias of ModelParent
 *
 * Deleting the parent deletes the model (`CASCADE`) unless the attribute declares `@OnDelete RESTRICT` or
 * `@OnDelete NONE`
 */
export type BelongTo<T extends Storable> = ModelParent<T>;
/**
 * Alias for ModelLink - defines a relation to another model
 *
 * Deleting the target does nothing to the model unless the attribute declares `@OnDelete <POLICY>`
 */
export type RelateTo<T extends Storable> = ModelLink<T>;
/**
 * Alias for ManyToMany - defines ownership of a collection of models
 *
 * Deleting the owner deletes the listed models (`CASCADE`) unless the attribute declares `@OnDelete RESTRICT` or
 * `@OnDelete NONE`
 */
export type Contains<T extends Storable> = ManyToMany<T>;

/**
 * Define a junction link between two models in a n:m relation
 *
 * This is used to define the junction model in a n:m relation with additional data
 * It does not require to have a symetric relation on the other side
 *
 * `linkA` is a {@link ModelParent}: deleting the model it targets deletes the junction (`CASCADE`).
 */
export class JunctionLink<T extends Storable, K extends Storable> implements Storable {
  /**
   * [webda primary key]
   */
  [WEBDA_PRIMARY_KEY] = ["linkA", "linkB"] as const;
  /**
   * Link a
   */
  linkA: ModelParent<T>;
  /**
   * Link b
   */
  linkB: ModelLink<K>;
  /**
   * Return the composite primary key (linkA + linkB)
   * @returns the composite primary key object
   */
  getPrimaryKey() {
    return { linkA: this.linkA.getPrimaryKey(), linkB: this.linkB.getPrimaryKey() };
  }
  /** @override */
  load(params: any): this {
    return this;
  }
  /**
   * Return a string UID combining both link keys
   * @returns the combined UID string
   */
  getUUID(): string {
    return encodePrimaryKey([this.linkA.getPrimaryKey(), this.linkB.getPrimaryKey()]);
  }
  /**
   * Return the proxied version of this model (identity for JunctionLink)
   * @returns this instance
   */
  toProxy() {
    return this;
  }
}
