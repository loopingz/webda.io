import type { ModelRefWithCreate } from "../relations.js";
import { SettablePrimaryKey, type ModelClass } from "../storable.js";
import { Helpers, PropertyPaths, ReadOnly } from "../types.js";
import { markLoaded } from "../tracking.js";
import { GET_MANY_SIZE, type Repository } from "./repository.js";
import { loadLinks, type HydrateOptions } from "../hydrate.js";
import type { AggregationResult, FindOptions, ModelFilter, QueryParameters, WebdaQLString } from "@webda/ql";
import type { AggregatedRow, AggregationSpec, CountOptions, CountResult, MetricSpec } from "../aggregation.js";

/**
 * Global registry mapping ModelClass constructors to their Repository instances.
 *
 * @internal — Populated by `Store.computeStores()`; not for app code. App code
 * reaches a repository via `useRepository(Model)` or static model methods
 * (`Model.create()`, `Model.query()`, `Model.ref()`).
 */
export const Repositories = new WeakMap<ModelClass, Repository<any>>();

/**
 * Return a repository for a model
 * @param arg - the model class to look up
 * @returns the repository for the model
 */
export function useRepository<T extends ModelClass>(arg: T): Repository<T> {
  let clazz: any = arg;
  while (!Repositories.has(clazz)) {
    clazz = Object.getPrototypeOf(clazz);
    if (clazz === null || clazz === Object) {
      throw new Error(`No repository found for ${arg.prototype.constructor.name}`);
    }
  }
  if (clazz !== arg) {
    console.warn(`Model class "${arg.name}" is not registered; falling back to ancestor "${clazz.name}"`);
  }
  return Repositories.get(clazz) as Repository<T>;
}

/**
 * Register a repository
 *
 * A model class with a static `wrapRepository(repository)` chooses what is registered: every write of the model goes
 * through it, whatever the store.
 *
 * @internal — Called by `Store.computeStores()`; not for app code.
 * @param model - the model class to register for
 * @param repository - the repository instance
 */
export function registerRepository<T extends ModelClass>(model: T, repository: Repository<T>): void {
  const { wrapRepository } = model as { wrapRepository?: (repository: Repository<T>) => Repository<T> };
  Repositories.set(model, wrapRepository ? wrapRepository.call(model, repository) : repository);
}

/**
 * Values for the placeholders of a query given to a model
 *
 * A named parameter cannot be called `hydrate`: an object with that key is the options of the query.
 */
export type ModelQueryParameters = QueryParameters & { hydrate?: never };

/**
 * Tell the options of a query from the values of its placeholders
 * @param query - the query
 * @param params - what follows the query
 * @param options - what follows the parameters
 * @returns the values of the placeholders and the links to hydrate
 */
function queryArguments(
  query: unknown,
  params: any,
  options: { hydrate?: readonly string[] } | undefined
): { params: any; hydrate: readonly string[] } {
  if (
    options === undefined &&
    Array.isArray(params?.hydrate) &&
    // A JSON filter always takes options; a query string takes them unless it has a placeholder of that name
    (typeof query !== "string" || !/:hydrate\b/.test(query))
  ) {
    const { hydrate, ...others } = params;
    return { params: typeof query === "string" ? undefined : others, hydrate };
  }
  return { params, hydrate: options?.hydrate ?? [] };
}

/** Static repository operations supplied by the storage mixin. */
export interface RepositoryStorageMethods {
  /**
   * Get the repository
   */
  getRepository<T extends ModelClass>(this: T): Repository<T>;
  /**
   * Create operation
   */
  create<T extends ModelClass>(this: T, data: Helpers<InstanceType<T>>, save?: boolean): Promise<InstanceType<T>>;
  /**
   * Query operation
   */
  query<T extends ModelClass>(
    this: T,
    query: WebdaQLString<InstanceType<T>>,
    params?: ModelQueryParameters,
    options?: HydrateOptions<InstanceType<T>>
  ): Promise<{ results: ReadOnly<InstanceType<T>>[]; continuationToken?: string }>;
  /**
   * Query operation
   */
  query<T extends ModelClass>(
    this: T,
    query: WebdaQLString<InstanceType<T>>,
    options: HydrateOptions<InstanceType<T>>
  ): Promise<{ results: ReadOnly<InstanceType<T>>[]; continuationToken?: string }>;
  /**
   * Query operation
   */
  query<T extends ModelClass>(
    this: T,
    filter: ModelFilter<InstanceType<T>>,
    options?: FindOptions<InstanceType<T>> & HydrateOptions<InstanceType<T>>
  ): Promise<{ results: ReadOnly<InstanceType<T>>[]; continuationToken?: string }>;
  /**
   * Perform iterate
   */
  iterate<T extends ModelClass>(
    this: T,
    query: WebdaQLString<InstanceType<T>>,
    params?: ModelQueryParameters,
    options?: HydrateOptions<InstanceType<T>>
  ): AsyncGenerator<ReadOnly<InstanceType<T>>, any, any>;
  /**
   * Perform iterate
   */
  iterate<T extends ModelClass>(
    this: T,
    query: WebdaQLString<InstanceType<T>>,
    options: HydrateOptions<InstanceType<T>>
  ): AsyncGenerator<ReadOnly<InstanceType<T>>, any, any>;
  /**
   * Perform iterate
   */
  iterate<T extends ModelClass>(
    this: T,
    filter: ModelFilter<InstanceType<T>>,
    options?: Pick<FindOptions<InstanceType<T>>, "orderBy"> & HydrateOptions<InstanceType<T>>
  ): AsyncGenerator<ReadOnly<InstanceType<T>>, any, any>;
  /**
   * Perform aggregate
   */
  aggregate<
    T extends ModelClass,
    const G extends readonly PropertyPaths<InstanceType<T>>[] = [],
    const M extends Record<string, MetricSpec<InstanceType<T>>> = Record<string, MetricSpec<InstanceType<T>>>
  >(
    this: T,
    spec: AggregationSpec<InstanceType<T>, G, M>,
    params?: QueryParameters
  ): Promise<AggregationResult<AggregatedRow<InstanceType<T>, G, M>>>;
  /**
   * Count operation
   */
  count<T extends ModelClass>(
    this: T,
    filter?: WebdaQLString<InstanceType<T>>,
    params?: QueryParameters,
    options?: CountOptions
  ): Promise<CountResult>;
  /**
   * Perform ref
   */
  ref<T extends ModelClass>(this: T, key: SettablePrimaryKey<InstanceType<T>>): ModelRefWithCreate<InstanceType<T>>;
}

/** Instance operations supplied by the storage mixin. */
export interface RepositoryStorageInstance {
  /**
   * Convert to proxy
   */
  toProxy(): this;
}

/**
 * MixIn that adds static repository methods (create, query, iterate, ref, getRepository)
 * to a base class, enabling Model classes to access their repository directly.
 *
 * @param Base - The base class to augment
 * @returns the augmented class with repository methods
 */
export function RepositoryStorageClassMixIn<TBase extends new (...args: any[]) => object>(
  Base: TBase
): TBase & RepositoryStorageMethods & (new (...args: any[]) => RepositoryStorageInstance) {
  return class extends Base {
    /**
     * Get the repository registered for this model class.
     * @returns the repository
     */
    static getRepository<T extends ModelClass>(this: T): Repository<T> {
      return useRepository(this);
    }

    /**
     * Create the object directly
     * @param this - the model class constructor
     * @param data - the initial data
     * @param save - whether to persist immediately
     * @returns the created model instance
     */
    static create<T extends ModelClass>(
      this: T,
      data: Helpers<InstanceType<T>>,
      save: boolean = true
    ): Promise<InstanceType<T>> {
      return useRepository(this).create(data, save);
    }

    /**
     * Query the object directly
     *
     * ```ts
     * Task.query("owner = ? AND priority >= ?", [user, 2]);
     * Task.query("owner = :owner", { owner: user });
     * Task.query({ owner: user, priority: { $gte: 2 } }, { limit: 10 });
     * Task.query("status = 'open'", { hydrate: ["owner", "project.customer"] });
     * Task.query("status = ?", ["open"], { hydrate: ["owner"] });
     * ```
     *
     * A JSON filter is converted to WebdaQL here, so repositories only ever receive query strings.
     * A value that is `undefined` in a JSON filter is refused: `{ owner: undefined }` would match every object. Use
     * `null` to match a missing value.
     * @param this - the model class constructor
     * @param query - the query string, optionally with `?` or `:name` placeholders, or a JSON filter
     * @param params - values for the placeholders: an array for `?`, an object for `:name`; or the find options of a JSON filter
     * @param options - `hydrate` loads links of the results with them
     * @returns the query results
     */
    static query<T extends ModelClass>(
      this: T,
      query: WebdaQLString<InstanceType<T>>,
      params?: ModelQueryParameters,
      options?: HydrateOptions<InstanceType<T>>
    ): Promise<{ results: ReadOnly<InstanceType<T>>[]; continuationToken?: string }>;
    /**
     * Query the object directly with a query string that has no placeholder
     * @param this - the model class constructor
     * @param query - the query string
     * @param options - `hydrate` loads links of the results with them
     * @returns the query results
     */
    static query<T extends ModelClass>(
      this: T,
      query: WebdaQLString<InstanceType<T>>,
      options: HydrateOptions<InstanceType<T>>
    ): Promise<{ results: ReadOnly<InstanceType<T>>[]; continuationToken?: string }>;
    /**
     * Query the object directly with a JSON filter, converted to WebdaQL
     * @param this - the model class constructor
     * @param filter - the JSON filter
     * @param options - ordering, limit, continuation token and links to hydrate
     * @returns the query results
     */
    static query<T extends ModelClass>(
      this: T,
      filter: ModelFilter<InstanceType<T>>,
      options?: FindOptions<InstanceType<T>> & HydrateOptions<InstanceType<T>>
    ): Promise<{ results: ReadOnly<InstanceType<T>>[]; continuationToken?: string }>;
    /**
     * Query the object directly with a query string or a JSON filter
     * @param this - the model class constructor
     * @param query - the query string or the JSON filter
     * @param paramsOrOptions - the placeholder values of a query string, or the options
     * @param options - the options of a query string with placeholders
     * @returns the query results
     */
    static async query<T extends ModelClass>(
      this: T,
      query: WebdaQLString<InstanceType<T>> | ModelFilter<InstanceType<T>>,
      paramsOrOptions?: QueryParameters | (FindOptions<InstanceType<T>> & HydrateOptions<InstanceType<T>>),
      options?: HydrateOptions<InstanceType<T>>
    ): Promise<{ results: ReadOnly<InstanceType<T>>[]; continuationToken?: string }> {
      const { params, hydrate } = queryArguments(query, paramsOrOptions, options);
      const found =
        typeof query === "string" || query === undefined || query === null
          ? await useRepository(this).query(query as string, params)
          : await useRepository(this).query((await import("@webda/ql")).toWebdaQL(query, params));
      found.results.forEach(markLoaded);
      await loadLinks(found.results, hydrate);
      return found as { results: ReadOnly<InstanceType<T>>[]; continuationToken?: string };
    }

    /**
     * Iterate through all objects
     * @param this - the model class constructor
     * @param query - the query string, optionally with `?` or `:name` placeholders, or a JSON filter
     * @param params - values for the placeholders: an array for `?`, an object for `:name`; or the ordering of a JSON filter
     * @param options - `hydrate` loads links of the objects with them, {@link GET_MANY_SIZE} objects at a time
     * @returns an async generator of model instances
     */
    static iterate<T extends ModelClass>(
      this: T,
      query: WebdaQLString<InstanceType<T>>,
      params?: ModelQueryParameters,
      options?: HydrateOptions<InstanceType<T>>
    ): AsyncGenerator<ReadOnly<InstanceType<T>>, any, any>;
    /**
     * Iterate through the objects matching a query string that has no placeholder
     * @param this - the model class constructor
     * @param query - the query string
     * @param options - `hydrate` loads links of the objects with them, {@link GET_MANY_SIZE} objects at a time
     * @returns an async generator of model instances
     */
    static iterate<T extends ModelClass>(
      this: T,
      query: WebdaQLString<InstanceType<T>>,
      options: HydrateOptions<InstanceType<T>>
    ): AsyncGenerator<ReadOnly<InstanceType<T>>, any, any>;
    /**
     * Iterate through the objects matching a JSON filter, converted to WebdaQL
     * @param this - the model class constructor
     * @param filter - the JSON filter
     * @param options - the ordering and the links to hydrate
     * @returns an async generator of model instances
     */
    static iterate<T extends ModelClass>(
      this: T,
      filter: ModelFilter<InstanceType<T>>,
      options?: Pick<FindOptions<InstanceType<T>>, "orderBy"> & HydrateOptions<InstanceType<T>>
    ): AsyncGenerator<ReadOnly<InstanceType<T>>, any, any>;
    /**
     * Iterate through the objects matching a query string or a JSON filter
     * @param this - the model class constructor
     * @param query - the query string or the JSON filter
     * @param paramsOrOptions - the placeholder values of a query string, or the options
     * @param options - the options of a query string with placeholders
     * @returns an async generator of model instances
     */
    static async *iterate<T extends ModelClass>(
      this: T,
      query: WebdaQLString<InstanceType<T>> | ModelFilter<InstanceType<T>>,
      paramsOrOptions?:
        QueryParameters | (Pick<FindOptions<InstanceType<T>>, "orderBy"> & HydrateOptions<InstanceType<T>>),
      options?: HydrateOptions<InstanceType<T>>
    ): AsyncGenerator<ReadOnly<InstanceType<T>>, any, any> {
      const { params, hydrate } = queryArguments(query, paramsOrOptions, options);
      const iterator =
        typeof query === "string" || query === undefined || query === null
          ? useRepository(this).iterate(query as string, params)
          : useRepository(this).iterate((await import("@webda/ql")).toWebdaQL(query, params));
      if (!hydrate.length) {
        for await (const item of iterator) {
          yield markLoaded(item) as ReadOnly<InstanceType<T>>;
        }
        return;
      }
      // Links are read for a group of objects at once: one by one would be one read per object and per link
      let group: ReadOnly<InstanceType<T>>[] = [];
      for await (const item of iterator) {
        if (group.push(markLoaded(item) as ReadOnly<InstanceType<T>>) === GET_MANY_SIZE) {
          await loadLinks(group, hydrate);
          yield* group;
          group = [];
        }
      }
      await loadLinks(group, hydrate);
      yield* group;
    }

    /**
     * Aggregate the objects directly
     *
     * ```ts
     * Task.aggregate({ groupBy: ["status"], metrics: { n: { count: "*" } } });
     * ```
     * @param this - the model class constructor
     * @param spec - filter, group by paths, metrics, ordering and limit
     * @param params - values for the placeholders of `spec.filter`
     * @returns the aggregated rows
     */
    static aggregate<
      T extends ModelClass,
      const G extends readonly PropertyPaths<InstanceType<T>>[] = [],
      const M extends Record<string, MetricSpec<InstanceType<T>>> = Record<string, MetricSpec<InstanceType<T>>>
    >(
      this: T,
      spec: AggregationSpec<InstanceType<T>, G, M>,
      params?: QueryParameters
    ): Promise<AggregationResult<AggregatedRow<InstanceType<T>, G, M>>> {
      return useRepository(this).aggregate(spec, params);
    }

    /**
     * Count the objects matching a filter directly
     *
     * ```ts
     * Task.count("status = ?", ["open"], { max: 10000 });
     * ```
     * No permission is checked: see `countModelWithPermissions` in `@webda/core` for a client total.
     * @param this - the model class constructor
     * @param filter - the WebdaQL filter; ORDER BY, LIMIT and OFFSET are ignored
     * @param params - values for the placeholders of the filter
     * @param options - `max` stops counting after max objects (relation "gte")
     * @returns the count
     */
    static count<T extends ModelClass>(
      this: T,
      filter?: WebdaQLString<InstanceType<T>>,
      params?: QueryParameters,
      options?: CountOptions
    ): Promise<CountResult> {
      return useRepository(this).count(filter, params, options);
    }

    /**
     * Get a reference to the model
     * @param this - the model class constructor
     * @param key - the primary key value
     * @returns a model reference with create capability
     */
    static ref<T extends ModelClass>(
      this: T,
      key: SettablePrimaryKey<InstanceType<T>>
    ): ModelRefWithCreate<InstanceType<T>> {
      return useRepository(this)!.ref(key as any);
    }

    /**
     * Return the proxied version of this model (identity by default)
     * @returns this instance
     */
    toProxy(): this {
      return this;
    }
  };
}
