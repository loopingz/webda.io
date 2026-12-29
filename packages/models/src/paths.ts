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
 * one. `undefined` removes the last key.
 * @param object - the object
 * @param path - the path, its keys joined with dots
 * @param value - the value
 * @throws Error for a path that names a prototype
 */
export function applyPath(object: any, path: string, value: unknown): void {
  if (isUnsafePath(path)) throw new TypeError(`Invalid path '${path}'`);
  const segments = path.split(".");
  const last = segments.pop()!;
  let holder = object;
  for (const [depth, segment] of segments.entries()) {
    // The attributes of a model may be accessors of its class
    const next = depth === 0 || Object.hasOwn(holder, segment) ? holder[segment] : undefined;
    if (next === null || typeof next !== "object" || Array.isArray(next)) {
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
      folded[name] = current === undefined || current === null ? undefined : JSON.parse(JSON.stringify(current));
    }
    applyPath(folded, path, value);
  }
  return folded;
}
