import { ModelNotFoundError } from "./errors.js";
import type { ModelLink, ModelLinksArray, ModelLinksSimpleArray } from "./relations.js";
import { readOneByOne } from "./repositories/repository.js";

/**
 * Symbol key of the method a forward link implements to be hydrated: it lists the targets it points to
 */
export const RelationTargets = Symbol("RelationTargets");

/**
 * One target of a link, as the loader reads it
 */
export interface LinkTarget {
  /**
   * Identity of the link, or of the item of a list of links, that points to the target
   */
  token: symbol;
  /**
   * Primary key of the target, undefined when the link points to nothing
   */
  key?: unknown;
  /**
   * Repository of the target
   * @returns the repository
   */
  repository(): LinkRepository;
}

/**
 * What the loader needs from a repository
 */
interface LinkRepository {
  /**
   * Read an object, rejecting when it does not exist
   */
  get(key: any): Promise<any>;
  /**
   * Read several objects, undefined for the ones that do not exist
   */
  getMany?(keys: any[]): Promise<any[]>;
  /**
   * Normalize a primary key
   */
  getPrimaryKey(key: any): any;
}

/**
 * What was loaded for each link, by its token: the model, or null when the target does not exist
 *
 * Kept out of the link: a model wrapped in a change-tracking proxy records every write below it as a change of
 * the model, and loading a target is not one. A token is a primitive, so it reads the same through such a proxy.
 */
const loaded = new WeakMap<symbol, object | null>();

/**
 * Create the identity under which a link keeps what was loaded for it
 * @returns the token
 */
export function linkToken(): symbol {
  return Symbol("RelationLoaded");
}

/**
 * What was loaded for a link
 * @param token - the token of the link
 * @returns the model, null when the target does not exist
 * @throws when the link was not hydrated
 */
export function loadedOf<T>(token: symbol): T | null {
  const model = loaded.get(token);
  if (model === undefined) {
    throw new Error("Link is not hydrated: load it with the 'hydrate' option, or read it with get()");
  }
  return model as T | null;
}

/**
 * Forget what was loaded for a link, when it changes
 * @param token - the token of the link
 */
export function forgetLoaded(token: symbol): void {
  loaded.delete(token);
}

/**
 * Resolve a link: from what was loaded when it was hydrated, from the store otherwise
 * @param token - the token of the link
 * @param key - the primary key of the target
 * @param read - reads the target from the store
 * @param options - the links of the target to hydrate
 * @param options.hydrate - their paths
 * @returns the target
 * @throws ModelNotFoundError when the link was hydrated and its target does not exist
 */
export async function resolveLink<T extends object>(
  token: symbol,
  key: unknown,
  read: () => Promise<T>,
  options?: { hydrate?: readonly string[] }
): Promise<T> {
  const known = loaded.get(token);
  if (known === null) {
    throw new ModelNotFoundError(String(key));
  }
  const model = (known as T | undefined) ?? (await read());
  if (options?.hydrate?.length) {
    await loadLinks([model], options.hydrate);
  }
  return model;
}

/** `true` for `any` */
type IsAny<T> = 0 extends 1 & T ? true : false;

/**
 * Model that a forward link points to: `never` for anything else, a reverse relation included
 */
export type LinkedModel<L> =
  IsAny<L> extends true
    ? never
    : L extends ModelLink<infer U>
      ? U
      : L extends ModelLinksSimpleArray<infer U>
        ? U
        : L extends ModelLinksArray<infer U, any>
          ? U
          : never;

/**
 * Links of a model that can be hydrated, as dotted paths that follow the links of the linked models
 *
 * ```ts
 * class Task extends UuidModel {
 *   owner: ModelLink<User>;
 *   project: ModelParent<Project>; // class Project { customer: ModelLink<Customer>; tasks: ModelRelated<Task, Project> }
 *   watchers: ModelLinksSimpleArray<User>;
 * }
 * // "owner" | "project" | "project.customer" | "watchers" | "owner.manager" | ...
 * type Paths = HydratePath<Task>;
 * ```
 *
 * A single link, the parent and a list of links (with or without data on each item) are named by their attribute; a
 * list hydrates every item, and the path goes on through the model of the items. A reverse relation (`ModelRelated`)
 * and an unknown name are refused. A path is checked on three levels (`"a.b.c"`): hydrate what a deeper one would
 * load with {@link hydrateLinks} on the models already loaded.
 */
export type HydratePath<T, D extends readonly unknown[] = [1, 1]> = {
  [K in keyof T & string]: LinkedModel<NonNullable<T[K]>> extends infer U
    ? [U] extends [never]
      ? never
      : K | (D extends readonly [unknown, ...infer R] ? `${K}.${HydratePath<U, R>}` : never)
    : never;
}[keyof T & string];

/**
 * Option of the methods that load models
 */
export interface HydrateOptions<T, P extends HydratePath<T> = HydratePath<T>> {
  /**
   * Links to load with the models: each link is read with the others of its level, with one read per linked model
   * whatever the number of models
   *
   * The link stays a link: `await link.get()` then answers without reading the store, and `link.loaded` is the model.
   */
  hydrate?: readonly P[];
}

/**
 * Read objects by key: with one request when the repository can, one by one otherwise
 * @param repository - the repository
 * @param keys - the keys
 * @returns the objects in the order of the keys, undefined for the ones that do not exist
 */
async function readMany(repository: LinkRepository, keys: unknown[]): Promise<any[]> {
  if (typeof repository.getMany === "function") {
    return repository.getMany(keys);
  }
  return readOneByOne(keys, async key => {
    try {
      return await repository.get(key);
    } catch (err) {
      if (err instanceof ModelNotFoundError) return undefined;
      throw err;
    }
  });
}

/** Links to hydrate on a model, each with the ones to hydrate on what it loads */
type PathTree = Map<string, PathTree>;

/**
 * Load the models behind the links of models already loaded
 *
 * Every load method takes the `hydrate` option through this function. The paths are followed level by level: at
 * each level every target is read with one `getMany` per linked model, whatever the number of models and of links
 * that lead to it. A target met several times during one call, through several links or several models, is read once
 * and is the same object everywhere.
 *
 * ```ts
 * const { results } = await Task.query("status = 'open'");
 * await hydrateLinks(results, ["owner", "project.customer"]);
 * results[0].project.loaded.customer.loaded.name;
 * ```
 * @param models - the models, the missing ones are skipped
 * @param paths - the links to hydrate
 * @returns when every link is loaded
 * @throws when a path names something that is not a forward link
 */
export function hydrateLinks<T extends object>(
  models: readonly (T | null | undefined)[],
  paths: readonly HydratePath<T>[]
): Promise<void> {
  return loadLinks(models, paths as readonly string[]);
}

/**
 * {@link hydrateLinks} for the load methods, whose paths were checked where they were given
 * @param models - the models, the missing ones are skipped
 * @param paths - the links to hydrate
 * @returns when every link is loaded
 */
export async function loadLinks(models: readonly unknown[], paths: readonly string[]): Promise<void> {
  const root: PathTree = new Map();
  for (const path of paths) {
    let node = root;
    for (const name of path.split(".")) {
      if (!node.has(name)) node.set(name, new Map());
      node = node.get(name)!;
    }
  }
  const read = new Map<LinkRepository, Map<string, object | null>>();
  let level: [Iterable<any>, PathTree][] = [[models, root]];
  while (level.length) {
    const targets: { token: symbol; repository: LinkRepository; uid: string; then: PathTree }[] = [];
    const wanted = new Map<LinkRepository, Map<string, unknown>>();
    for (const [holders, tree] of level) {
      for (const model of holders) {
        if (model === undefined || model === null) continue;
        for (const [name, then] of tree) {
          const link = model[name];
          if (link === undefined || link === null) continue;
          if (typeof link[RelationTargets] !== "function") {
            throw new Error(`Cannot hydrate '${name}' of ${model.constructor.name}: it is not a link to another model`);
          }
          for (const target of link[RelationTargets]() as LinkTarget[]) {
            if (target.key === undefined || target.key === null) {
              loaded.set(target.token, null);
              continue;
            }
            const repository = target.repository();
            const uid = repository.getPrimaryKey(target.key).toString();
            targets.push({ token: target.token, repository, uid, then });
            if (!read.has(repository)) read.set(repository, new Map());
            if (!read.get(repository)!.has(uid)) {
              if (!wanted.has(repository)) wanted.set(repository, new Map());
              wanted.get(repository)!.set(uid, target.key);
            }
          }
        }
      }
    }
    await Promise.all(
      [...wanted].map(async ([repository, keys]) => {
        const objects = await readMany(repository, [...keys.values()]);
        [...keys.keys()].forEach((uid, i) => read.get(repository)!.set(uid, objects[i] ?? null));
      })
    );
    const next = new Map<PathTree, Set<object>>();
    for (const { token, repository, uid, then } of targets) {
      const model = read.get(repository)!.get(uid)!;
      loaded.set(token, model);
      if (model && then.size) {
        if (!next.has(then)) next.set(then, new Set());
        next.get(then)!.add(model);
      }
    }
    level = [...next].map(([then, holders]) => [holders, then]);
  }
}
