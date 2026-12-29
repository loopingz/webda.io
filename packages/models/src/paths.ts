/** The keys that reach the prototype of an object */
const UNSAFE = ["__proto__", "constructor", "prototype"];

/**
 * Whether a path could write outside of the object it is applied to
 * @param path - the path, its keys joined with dots
 * @returns true when one of its keys names a prototype
 */
export function isUnsafePath(path: string): boolean {
  return path.split(".").some(segment => UNSAFE.includes(segment));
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
 * The objects missing on the way are created, a value that is not an object is replaced by one. `undefined` removes
 * the last key.
 * @param object - the object
 * @param path - the path, its keys joined with dots
 * @param value - the value
 * @throws Error for a path that names a prototype
 */
export function applyPath(object: any, path: string, value: unknown): void {
  if (isUnsafePath(path)) throw new Error(`Invalid path '${path}'`);
  const segments = path.split(".");
  const last = segments.pop()!;
  let holder = object;
  for (const [depth, segment] of segments.entries()) {
    // The attributes of a model may be accessors of its class
    const next = depth === 0 || Object.hasOwn(holder, segment) ? holder[segment] : undefined;
    if (next === null || typeof next !== "object") {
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
 * Get the attributes that a patch writes, the ones reached by a path included
 * @param patch - the patch
 * @returns the names of the attributes
 */
export function patchedAttributes(patch: object): string[] {
  return [...new Set(Object.keys(patch).map(key => key.split(".")[0]))];
}
