import type { ModelClass } from "../storable.js";
import { getTypeResolver } from "../types-resolver.js";

/** Start of every namespaced storage key: no model can create a record under a key starting with it */
export const NAMESPACE_PREFIX = "$webda$";

/**
 * Namespace of the storage keys of a model, for the storages shared by unrelated models
 *
 * A framework model whose records carry an authority (tokens, revocations, identities...) declares it with a static
 * `StorageNamespace`, inherited by its subclasses, so a record of an application model never takes one of its keys.
 * @param model - the model
 * @returns the namespace, undefined for a model keyed by its bare primary key
 */
export function storageNamespace(model: any): string | undefined {
  return model?.StorageNamespace;
}

/**
 * View of a storage map shared by several models holding the records of one namespace under
 * `$webda$<namespace>$<key>`, given and asked by their bare key
 *
 * Records stored under their bare key by an earlier version stay readable, and are written in place, when their
 * stored type is one of the namespace.
 */
export class NamespacedMap extends Map<string, string> {
  /** Start of the storage keys of the namespace */
  private readonly prefix: string;
  /** The model declaring the namespace: the records of its family belong to it */
  private readonly root: ModelClass;
  /** Keys by stored type, when the storage indexes them (see `TypeIndexedMap`) */
  readonly keysOfTypes?: (accept: (type: string | undefined) => boolean) => string[];

  /**
   * Create the view of a namespace
   * @param storage - the shared storage
   * @param model - a model of the namespace
   * @param tableRoot - the model owning the untyped records of the storage
   */
  constructor(
    private readonly storage: Map<string, string>,
    model: ModelClass,
    private readonly tableRoot?: ModelClass
  ) {
    super();
    const namespace = storageNamespace(model);
    this.prefix = `${NAMESPACE_PREFIX}${namespace}$`;
    let root: any = model;
    while (storageNamespace(Object.getPrototypeOf(root)) === namespace) {
      root = Object.getPrototypeOf(root);
    }
    this.root = root;
    const indexed = storage as unknown as Pick<NamespacedMap, "keysOfTypes">;
    if (typeof indexed.keysOfTypes === "function") {
      this.keysOfTypes = accept => {
        const keys: string[] = [];
        for (const key of indexed.keysOfTypes!(accept)) {
          const bare = this.bareKey(key);
          if (bare !== undefined) keys.push(bare);
        }
        return keys;
      };
    }
  }

  /**
   * Whether a value stored under a bare key is a record of this namespace
   * @param value - the stored value
   * @returns true when its type belongs to the namespace
   */
  private owns(value: string | undefined): boolean {
    let type: unknown;
    try {
      type = JSON.parse(value!)?.__type;
    } catch {
      return false;
    }
    return getTypeResolver(this.root).belongsToModel(this.root, type as string | undefined, this.tableRoot);
  }

  /**
   * Key of a record in the namespace
   * @param key - the storage key
   * @returns the bare key, undefined for a record of another model or replaced by a namespaced one
   */
  private bareKey(key: string): string | undefined {
    if (key.startsWith(this.prefix)) {
      return key.substring(this.prefix.length);
    }
    return !key.startsWith(NAMESPACE_PREFIX) && !this.storage.has(this.prefix + key) && this.owns(this.storage.get(key))
      ? key
      : undefined;
  }

  /**
   * Storage key of a record
   * @param key - the bare key
   * @returns the key the record is stored under, or is to be created under
   */
  private storageKey(key: string): string {
    const namespaced = this.prefix + key;
    return !this.storage.has(namespaced) && !key.startsWith(NAMESPACE_PREFIX) && this.owns(this.storage.get(key))
      ? key
      : namespaced;
  }

  /** @override */
  get(key: string): string | undefined {
    return this.storage.get(this.storageKey(key));
  }

  /** @override */
  has(key: string): boolean {
    return this.storage.has(this.storageKey(key));
  }

  /** @override */
  set(key: string, value: string): this {
    this.storage.set(this.storageKey(key), value);
    return this;
  }

  /** @override */
  delete(key: string): boolean {
    return this.storage.delete(this.storageKey(key));
  }

  /** @override */
  *keys(): MapIterator<string> {
    for (const key of this.storage.keys()) {
      const bare = this.bareKey(key);
      if (bare !== undefined) yield bare;
    }
  }

  /** @override */
  *values(): MapIterator<string> {
    for (const [, value] of this.entries()) yield value;
  }

  /** @override */
  *entries(): MapIterator<[string, string]> {
    for (const key of this.keys()) yield [key, this.get(key)!];
  }

  /** @override */
  [Symbol.iterator](): MapIterator<[string, string]> {
    return this.entries();
  }

  /** @override */
  get size(): number {
    return [...this.keys()].length;
  }

  /**
   * Clear the whole storage
   * @override
   */
  clear(): void {
    this.storage.clear();
  }
}

/**
 * Storage to give to the repository of a model
 * @param storage - the storage shared by the models of a store
 * @param model - the model
 * @param tableRoot - the model owning the untyped records of the storage
 * @returns the view of its namespace, or the storage itself for a model without namespace
 */
export function namespacedStorage(
  storage: Map<string, string>,
  model: ModelClass,
  tableRoot?: ModelClass
): Map<string, string> {
  return storageNamespace(model) ? new NamespacedMap(storage, model, tableRoot) : storage;
}
