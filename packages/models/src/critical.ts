/**
 * Critical attributes (`@critical` on an attribute of a model or of a behavior): credentials and key material
 *
 * A critical attribute never travels with its object. It is kept in a property that is not enumerable, so that
 * `JSON.stringify`, a spread, `Object.keys`, `for...in` and what a logger prints leave it out, while the code that
 * names it still reads it. Only a store reads the full form, with {@link withStoredForm}.
 */

import { SERIALIZED_ATTRIBUTES } from "@webda/serialize";

/** The critical attributes of the classes, by prototype: the ones of the parent classes first */
const declared = new WeakMap<object, readonly string[]>();

/**
 * The method of a class with critical attributes that copies data, or another object, onto an object: the generated
 * code hydrates a behavior with it. {@link defineCritical} gives the class one that calls {@link assignAll}; a class
 * declares its own to finish its hydration, and calls `assignAll` in it.
 */
export const ASSIGN_ALL: unique symbol = Symbol.for("webda.assignAll") as any;

/** How many {@link withStoredForm} are running: they are synchronous, so they only nest */
let storedForms = 0;

/**
 * Read the stored form of objects: while `read` runs, the `toJSON()` of an object includes its critical attributes
 *
 * For the stores only, around what turns an object, or a patch holding objects, into what they persist. `read` is
 * synchronous: the stored form is never what is serialized by code that runs meanwhile.
 * @param read - serializes the objects (`JSON.stringify`, `toJSON()`, a serializer)
 * @returns what `read` returns
 */
export function withStoredForm<T>(read: () => T): T {
  storedForms++;
  try {
    return read();
  } finally {
    storedForms--;
  }
}

/**
 * Whether a stored form is being read, see {@link withStoredForm}
 * @returns true inside `withStoredForm`
 */
export function isStoredForm(): boolean {
  return storedForms > 0;
}

/**
 * The critical attributes of an object: the ones its class declares and the ones it inherits
 * @param object - a model, a behavior, or anything else
 * @returns their names, none for an object without critical attribute
 */
export function criticalAttributes(object: unknown): readonly string[] {
  if (object === null || typeof object !== "object") {
    return [];
  }
  for (let prototype = Object.getPrototypeOf(object); prototype; prototype = Object.getPrototypeOf(prototype)) {
    const names = declared.get(prototype);
    if (names) {
      return names;
    }
  }
  return [];
}

/**
 * Copy the critical attributes of an object onto another one: a spread or `Object.assign` leaves them behind
 *
 * They stay hidden on an object of the same class, and are ordinary attributes of a plain object.
 * @param target - the object that receives them
 * @param source - the object that holds them
 * @param names - the attributes, the critical ones of `source` by default
 * @returns the target
 */
export function copyCritical<T extends object>(target: T, source: any, names = criticalAttributes(source)): T {
  for (const name of names) {
    const value = source[name];
    if (value !== undefined) {
      (target as any)[name] = value;
    }
  }
  return target;
}

/**
 * `Object.assign` that also carries the critical attributes of each source: use it wherever an object that may be a
 * model or a behavior is copied onto another one
 *
 * An attribute the source never had is left as it is on the target; one it holds without value is cleared.
 * @param target - the object that receives the attributes
 * @param sources - the objects, or plain data, to copy
 * @returns the target
 */
export function assignAll<T extends object>(target: T, ...sources: any[]): T {
  const own = criticalAttributes(target);
  for (const source of sources) {
    if (source === null || typeof source !== "object") continue;
    Object.assign(target, source);
    // The ones of the target too: an object of another copy of its class is not known as holding any
    for (const name of new Set([...criticalAttributes(source), ...own])) {
      if (Object.hasOwn(source, name)) {
        (target as any)[name] = source[name];
      }
    }
  }
  return target;
}

/**
 * A spread that also carries the critical attributes: plain data holding every attribute of an object
 * @param source - a model, a behavior or plain data
 * @returns the copy, or the source when it is not an object
 */
export function spreadAll<T>(source: T): T {
  return source !== null && typeof source === "object" ? (assignAll({}, source) as T) : source;
}

/** The copies made by {@link hideCritical}, whose attributes that are not enumerable are critical values */
const hiddenCopies = new WeakSet<object>();

/**
 * Whether a value is plain data: not a model or a behavior, which hide their critical attributes themselves
 * @param value - the value
 * @returns true for an object without class
 */
function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

/**
 * A copy of a patch whose critical values are still read by name and no longer travel with it: what an event shows
 *
 * A key of a patch is an attribute or a path. Its value is critical when the path names or goes through a critical
 * attribute, and data given for a behavior holds the critical attributes of that behavior.
 * @param patch - the patch: anything but plain data has nothing to hide
 * @param holder - an object of the class that is patched, with its behaviors: it tells what is critical
 * @returns the copy, to give to {@link revealCritical} before it is written, or undefined when nothing is critical
 */
export function hideCritical<T>(patch: T, holder: any): T | undefined {
  if (!isPlain(patch)) return undefined;
  const copy: any = {};
  let found = false;
  for (const [key, value] of Object.entries(patch)) {
    let at = holder;
    let critical = false;
    for (const name of key.split(".")) {
      critical ||= criticalAttributes(at).includes(name);
      // Only what the holder holds itself: an accessor of the class would run without the values it reads
      at = at && Object.getOwnPropertyDescriptor(at, name)?.value;
    }
    const inside = critical ? undefined : hideCritical(value, at);
    Object.defineProperty(copy, key, {
      value: inside ?? value,
      enumerable: !critical,
      writable: true,
      configurable: true
    });
    found ||= critical || inside !== undefined;
  }
  if (!found) return undefined;
  hiddenCopies.add(copy);
  return copy;
}

/**
 * The patch to write for a copy made by {@link hideCritical}, with what the listeners of the event changed in it
 * @param shown - the copy, or any other value
 * @returns plain data with every value, or the value itself when it is not such a copy
 */
export function revealCritical<T>(shown: T): T {
  if (shown === null || typeof shown !== "object" || !hiddenCopies.has(shown)) return shown;
  return Object.fromEntries(
    Object.getOwnPropertyNames(shown).map(name => [name, revealCritical((shown as any)[name])])
  ) as T;
}

/**
 * Give back its critical attributes to an object rebuilt from the JSON form of another one, at any depth: what a
 * round trip through JSON, which never holds them, has to do before the result replaces the original
 * @param target - the rebuilt object
 * @param source - the object it was built from
 * @param seen - the objects already visited
 * @returns the target
 */
export function carryCritical<T extends object>(target: T, source: any, seen = new Set<unknown>()): T {
  if (source === null || typeof source !== "object" || seen.has(source)) {
    return target;
  }
  seen.add(source);
  for (const name of criticalAttributes(source)) {
    if (Object.hasOwn(source, name)) {
      (target as any)[name] = source[name];
    }
  }
  for (const key of Object.keys(source)) {
    const value = (target as any)[key];
    if (value !== null && typeof value === "object" && value !== source[key]) {
      carryCritical(value, source[key], seen);
    }
  }
  return target;
}

/**
 * Declare the critical attributes of a class. The compiler calls it for a class with `@critical` attributes; a class
 * that is not compiled by Webda calls it in a `static` block, and declares the attributes with `declare`: a field
 * would be defined on each object, enumerable.
 *
 * Each attribute becomes an accessor of the prototype whose setter defines the value on the object, not enumerable.
 * `toJSON()` adds the attributes that have a value to what the class returns while a stored form is read.
 * @param type - the class
 * @param type.prototype - its prototype
 * @param names - the attributes it declares
 */
export function defineCritical(type: { prototype: any }, names: readonly string[]): void {
  const { prototype } = type;
  const all = [...new Set([...criticalAttributes(prototype), ...(declared.get(prototype) ?? []), ...names])];
  declared.set(prototype, all);
  for (const name of names) {
    Object.defineProperty(prototype, name, {
      configurable: true,
      enumerable: false,
      /**
       * Without value until the attribute is set on the object
       * @returns undefined
       */
      get(): undefined {
        return undefined;
      },
      /**
       * Define the attribute on the object, where an assignment keeps it not enumerable
       * @param value - its value
       */
      set(value: unknown) {
        Object.defineProperty(this, name, { value, writable: true, configurable: true, enumerable: false });
      }
    });
  }
  // For the generated code, which cannot import: it hydrates a behavior from data or from another object
  if (!(ASSIGN_ALL in prototype)) {
    Object.defineProperty(prototype, ASSIGN_ALL, {
      configurable: true,
      writable: true,
      enumerable: false,
      /**
       * Copy data or another object onto this one, with its critical attributes
       * @param source - what to copy
       * @returns this object
       */
      value: function assignAllTo(this: any, source: unknown): any {
        return assignAll(this, source);
      }
    });
  }
  Object.defineProperty(prototype, SERIALIZED_ATTRIBUTES, {
    configurable: true,
    writable: true,
    enumerable: false,
    /**
     * What a serializer adds to the enumerable attributes: the critical ones for a store, one without value
     * included, as the records hold the class fields they were
     * @returns their names while a stored form is read
     */
    value: function storedAttributes(this: any): readonly string[] {
      return storedForms > 0 ? criticalAttributes(this) : [];
    }
  });
  const toJSON: (() => any) | undefined = prototype.toJSON;
  Object.defineProperty(prototype, "toJSON", {
    configurable: true,
    writable: true,
    enumerable: false,
    /**
     * The JSON form of the object, with its critical attributes for a store
     * @returns what the class returns, completed while a stored form is read
     */
    value: function toJSONWithCritical(this: any): any {
      const json = toJSON ? toJSON.call(this) : this;
      if (storedForms === 0 || json === null || typeof json !== "object" || Array.isArray(json)) {
        return json;
      }
      // On a copy: what the class returned can be an object it keeps, which would then hold the secrets for good
      return copyCritical({ ...json }, this, all);
    }
  });
}
