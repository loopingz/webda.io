import { withStoredForm } from "./critical.js";

/** The keys that reach the prototype of an object */
const UNSAFE = ["__proto__", "constructor", "prototype"];

/**
 * Whether a path could write outside of the object it is applied to
 * @param path - the path, its keys joined with dots
 * @returns true when one of its keys names a prototype
 */
export function isUnsafePath(path: string): boolean {
  return path.split(".").some(isUnsafeKey);
}

/**
 * Whether a key names a prototype
 * @param key - the key
 * @returns true for `__proto__`, `constructor` and `prototype`
 */
export function isUnsafeKey(key: string): boolean {
  return UNSAFE.includes(key);
}

/**
 * Whether a patch names nested values
 * @param patch - the patch
 * @returns true when one of its keys is a path
 */
export function hasPaths(patch: object): boolean {
  return Object.keys(patch).some(key => key.includes("."));
}

/**
 * Write the value named by a path in an object, as every store does for a patch
 *
 * The objects missing on the way are created, a value that is not an object (`null`, a text, a list) is replaced by
 * one. `undefined` removes the last key, and changes nothing when there is no object to remove it from.
 * @param object - the object
 * @param path - the path, its keys joined with dots
 * @param value - the value
 * @throws Error for a path that names a prototype
 */
export function applyPath(object: any, path: string, value: unknown): void {
  // Compared one by one, before anything is written: a key that names a prototype is never used as a property name
  const segments = path.split(".").map(key => {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new TypeError(`Invalid path '${path}'`);
    }
    return key;
  });
  const last = segments.pop()!;
  let holder = object;
  for (const [depth, segment] of segments.entries()) {
    // The attributes of a model may be accessors of its class
    const next = depth === 0 || Object.hasOwn(holder, segment) ? holder[segment] : undefined;
    if (next === null || typeof next !== "object" || Array.isArray(next)) {
      if (value === undefined) return;
      if (depth === 0) holder[segment] = {};
      else Object.defineProperty(holder, segment, { value: {}, writable: true, enumerable: true, configurable: true });
    }
    holder = holder[segment];
  }
  if (value === undefined) {
    delete holder[last];
  } else if (segments.length === 0) {
    holder[last] = value;
  } else {
    Object.defineProperty(holder, last, { value, writable: true, enumerable: true, configurable: true });
  }
}

/**
 * Remember what {@link applyPath}, or the write of an attribute, is about to change in an object
 *
 * A path changes one value: the one it names, or the first one on its way that is not an object. Only this value is
 * kept, not a copy of the object.
 * @param object - the object
 * @param path - the attribute, or the path with its keys joined by dots
 * @returns a function that puts the value back
 */
export function pathUndo(object: any, path: string): () => void {
  const segments = path.split(".");
  let holder = object;
  for (let depth = 0; ; depth++) {
    const segment = segments[depth];
    // The attributes of a model may be accessors of its class
    const top = depth === 0;
    const had = top ? holder[segment] !== undefined : Object.hasOwn(holder, segment);
    const previous = had ? holder[segment] : undefined;
    const walked = previous !== null && typeof previous === "object" && !Array.isArray(previous);
    if (depth === segments.length - 1 || !walked) {
      const changed = holder;
      return () => {
        if (!had) {
          delete changed[segment];
          if (changed[segment] !== undefined) changed[segment] = undefined;
        } else if (top) {
          changed[segment] = previous;
        } else {
          Object.defineProperty(changed, segment, {
            value: previous,
            writable: true,
            enumerable: true,
            configurable: true
          });
        }
      };
    }
    holder = previous;
  }
}

/**
 * Give an object as a patch leaves it: its attributes replaced, the values named by its paths written
 *
 * For what listens to a patch before it is written, and needs the object it gives. The object and the patch are left
 * as they are: the objects on the way of a path are copied.
 * @param object - the object, as stored
 * @param patch - the patch, see {@link applyPath} for its paths
 * @returns a copy of the object with the patch applied
 */
export function applyPatch<T extends object>(object: T, patch: object): T {
  const result: any = { ...object };
  const copied = new Set<object>();
  for (const [key, value] of Object.entries(patch)) {
    if (!key.includes(".")) {
      if (value === undefined) delete result[key];
      else result[key] = value;
      continue;
    }
    if (isUnsafePath(key)) throw new TypeError(`Invalid path '${key}'`);
    let holder = result;
    for (const segment of key.split(".").slice(0, -1)) {
      const next = Object.hasOwn(holder, segment) ? holder[segment] : undefined;
      if (next === null || typeof next !== "object" || Array.isArray(next)) break;
      if (!copied.has(next)) {
        holder[segment] = { ...next };
        copied.add(holder[segment]);
      }
      holder = holder[segment];
    }
    applyPath(result, key, value);
  }
  return result;
}

/**
 * Split a patch between the attributes it replaces and the nested values it names
 * @param patch - the patch
 * @returns the attributes, as an object of the same class when there is no path, and the nested values by path
 */
export function splitPatch<T extends object>(patch: T): { attributes: T; paths: [string, unknown][] } {
  if (!hasPaths(patch)) return { attributes: patch, paths: [] };
  const attributes: any = {};
  const paths: [string, unknown][] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (key.includes(".")) paths.push([key, value]);
    else attributes[key] = value;
  }
  return { attributes, paths };
}

/**
 * What a patch writes, for a store
 */
export interface PatchWrites {
  /** The attributes replaced: the patch itself when it is an object of a class, e.g. a model saved whole */
  attributes: Record<string, any>;
  /** The attributes removed, the ones with an `undefined` value in plain data */
  removed: string[];
  /** The nested values written, by the keys of their path: an `undefined` value removes the last key */
  paths: { path: string[]; value: unknown }[];
}

/**
 * Read a patch as every store writes it
 * @param patch - the patch
 * @returns the attributes it replaces, the ones it removes and the nested values it writes
 * @throws Error for a path that names a prototype or has an empty key
 */
export function readPatch(patch: object): PatchWrites {
  const prototype = Object.getPrototypeOf(patch);
  if (prototype !== Object.prototype && prototype !== null) {
    return { attributes: patch, removed: [], paths: [] };
  }
  const writes: PatchWrites = { attributes: {}, removed: [], paths: [] };
  for (const [key, value] of Object.entries(patch)) {
    if (key.includes(".")) {
      const path = key.split(".");
      if (isUnsafePath(key) || path.includes("")) throw new TypeError(`Invalid path '${key}'`);
      writes.paths.push({ path, value });
    } else if (value === undefined) {
      writes.removed.push(key);
    } else {
      writes.attributes[key] = value;
    }
  }
  return writes;
}

/**
 * Rewrite a patch for a store that only writes whole attributes: the attribute of each path, read from the stored
 * object, with the value of the path written in it
 * @param patch - the patch
 * @param stored - the stored object
 * @returns the patch without any path, the patch itself when it has none
 */
export function foldPaths<T extends object>(patch: T, stored: any): T {
  const { attributes, paths } = splitPatch(patch);
  if (!paths.length) return patch;
  const folded: any = { ...attributes };
  for (const [path, value] of paths) {
    const name = path.split(".")[0];
    if (!Object.hasOwn(folded, name)) {
      const current = stored?.[name];
      // The stored form: the attribute is written back whole, with the critical attributes it holds
      folded[name] = current === undefined ? undefined : withStoredForm(() => JSON.parse(JSON.stringify(current)));
    }
    applyPath(folded, path, value);
  }
  return folded;
}

/**
 * A value written at a path of a stored object, `undefined` to remove what the path names
 */
export interface PathWrite {
  /** The attribute, then the keys of the objects below it */
  path: string[];
  /** The value */
  value: unknown;
}

/**
 * Whether a stored value is an object that a path goes through
 * @param value - the value, as the client of the store reads it
 * @returns true for a plain object: not for a list, an object of a class or null
 */
function isMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

/**
 * Rewrite the writes of a patch for the object a store holds, when the store refuses, or writes otherwise, a path
 * through a value that is not an object
 *
 * A value written below what is not an object replaces it by an object, written whole; nothing is removed from it.
 * @param writes - the writes of the patch
 * @param stored - the stored object, as read
 * @returns the writes, and the paths that are written whole because they did not hold an object
 */
export function writesOn(writes: PathWrite[], stored: any): { writes: PathWrite[]; replaced: string[][] } {
  const planned: PathWrite[] = [];
  const replaced = new Map<string, PathWrite>();
  for (const write of writes) {
    let holder = stored;
    let depth = 0;
    while (depth < write.path.length - 1) {
      const next = Object.hasOwn(holder, write.path[depth]) ? holder[write.path[depth]] : undefined;
      if (!isMap(next)) break;
      holder = next;
      depth++;
    }
    if (depth === write.path.length - 1) {
      planned.push(write);
    } else if (write.value !== undefined) {
      const path = write.path.slice(0, depth + 1);
      const id = JSON.stringify(path);
      if (!replaced.has(id)) {
        replaced.set(id, { path, value: {} });
        planned.push(replaced.get(id)!);
      }
      applyPath(replaced.get(id), ["value", ...write.path.slice(depth + 1)].join("."), write.value);
    }
  }
  return { writes: planned, replaced: [...replaced.values()].map(write => write.path) };
}
