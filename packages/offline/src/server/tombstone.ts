import { WebdaError } from "@webda/core";
import { WEBDA_PRIMARY_KEY, WEBDA_PRIMARY_KEY_SEPARATOR, WEBDA_STORAGE } from "@webda/models";

/**
 * Symbols of a model that hold no attribute
 */
const MODEL_SYMBOLS: PropertyKey[] = [WEBDA_PRIMARY_KEY, WEBDA_PRIMARY_KEY_SEPARATOR];
/**
 * Symbols the language reads by itself: `Symbol.toPrimitive`, `Symbol.toStringTag`...
 */
const LANGUAGE_SYMBOLS = new Set<PropertyKey>(
  Object.getOwnPropertyNames(Symbol)
    .map(name => (Symbol as any)[name])
    .filter(value => typeof value === "symbol")
);

/**
 * What stands for a deleted object while its read permission is asked
 *
 * Only the attributes that were kept can be reached. The guard does not list what is missing: every access that is not
 * to a kept attribute or to a method of the class is refused, enumerations included, since their answer would leave
 * attributes out without telling. A refusal is remembered, for a permission that catches the error.
 */
export class TombstoneGuard {
  /**
   * First access that was refused, undefined when the permission only used what was kept
   */
  refused?: string;

  /**
   * Create a guard
   * @param names - the attributes that were kept, also the ones that had no value
   */
  constructor(protected names: Set<string>) {}

  /**
   * Refuse an access
   * @param access - what was accessed
   * @throws WebdaError.NotFound always
   */
  protected refuse(access: string): never {
    this.refused ??= access;
    throw new WebdaError.NotFound("Object not found");
  }

  /**
   * Whether a key is a kept attribute
   * @param key - the key
   * @returns true for a kept attribute
   */
  protected isKept(key: PropertyKey): boolean {
    return typeof key === "string" && this.names.has(key);
  }

  /**
   * Whether a key is defined by the class: a method, or a getter that reads the attributes through the guard
   * @param target - the object
   * @param key - the key
   * @returns true when the class defines it, and the object does not
   */
  protected isOfClass(target: object, key: PropertyKey): boolean {
    if (Object.getOwnPropertyDescriptor(target, key)) return false;
    let proto = Object.getPrototypeOf(target);
    while (proto && !Object.getOwnPropertyDescriptor(proto, key)) proto = Object.getPrototypeOf(proto);
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, key);
    return typeof descriptor?.value === "function" || descriptor?.get !== undefined;
  }

  /**
   * Wrap an object, or the storage of its accessors
   * @param target - the object, holding the kept attributes only
   * @returns the guarded object
   */
  wrap<T extends object>(target: T): T {
    const refuse = (action: string) => () => this.refuse(action);
    return new Proxy(target, {
      get: (_, key, receiver) => {
        if (key === WEBDA_STORAGE) {
          return this.wrap((target as any)[WEBDA_STORAGE]);
        }
        if (this.isKept(key) || MODEL_SYMBOLS.includes(key) || this.isOfClass(target, key)) {
          return Reflect.get(target, key, receiver);
        }
        return LANGUAGE_SYMBOLS.has(key) ? undefined : this.refuse(`'${String(key)}'`);
      },
      has: (_, key) => (this.isKept(key) ? Reflect.has(target, key) : this.refuse(`'${String(key)}'`)),
      // What the class defines is not on the object: telling it says nothing of the attributes
      getOwnPropertyDescriptor: (_, key) =>
        this.isKept(key) || this.isOfClass(target, key)
          ? Reflect.getOwnPropertyDescriptor(target, key)
          : this.refuse(`'${String(key)}'`),
      ownKeys: refuse("the list of the attributes"),
      set: refuse("a write"),
      defineProperty: refuse("a write"),
      deleteProperty: refuse("a write"),
      setPrototypeOf: refuse("a write"),
      preventExtensions: refuse("a write")
    });
  }
}

/**
 * Whether a value is the same once stored as JSON: a `Map` or a `Set` would come back empty
 * @param value - the value
 * @returns false when it holds a collection JSON has no form for
 */
export function isJsonValue(value: any): boolean {
  if (value === null || typeof value !== "object" || typeof value.toJSON === "function") {
    return true;
  }
  if (value instanceof Map || value instanceof Set || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return false;
  }
  return Object.values(value).every(isJsonValue);
}
