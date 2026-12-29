import { WEBDA_STORAGE } from "./storable.js";
import { rawOf, recordChanges } from "./tracking.js";

/** A condition on the write of an object */
export interface WriteCondition {
  /**
   * Attribute to check, dotted for a nested one, or a list of them
   */
  field: string | string[];
  /**
   * Value the stored record must hold, `undefined` for an absent attribute; the list of them for several attributes
   */
  expected: unknown;
}

/** The protected attributes of the objects, as they were read or last written */
const states = new WeakMap<object, Map<string, string>>();
/** What was given to the store for a patch, by the patch of the caller, when it was copied */
export const copiedPatches = new WeakMap<object, object>();
const conditions = new WeakMap<object, WriteCondition>();
let unreadable = 0;

/** Where the key of the object is kept, next to its attributes */
const KEY = "";

/** Also known to another copy of this module */
const LEFT_OUT = Symbol.for("webda.leftOut");

/**
 * Text that changes when a value does
 * @param value - the value
 * @returns the text; a new one each time for a value that cannot be compared, which is then written
 */
export function fingerprint(value: unknown): string {
  try {
    return `${JSON.stringify(value, function rawFields(this: any, key: string, json: any): unknown {
      const raw = this[key];
      if (typeof raw === "bigint") return `${raw}n`;
      if (raw instanceof Map || raw instanceof Set) return [...raw];
      // The fields that the `toJSON()` of a nested object may leave out
      const fields = json !== raw && raw && !ArrayBuffer.isView(raw) ? Object.keys(raw) : [];
      return fields.length ? { json, fields: { ...raw } } : json;
    })}`;
  } catch {
    return `unreadable:${unreadable++}`;
  }
}

/**
 * Get the key of an object
 * @param object - the object
 * @returns the key; a new text each time for a record without key, which is then written whole
 */
function keyOf(object: any): string {
  try {
    return String(object.getPrimaryKey());
  } catch {
    return `unreadable:${unreadable++}`;
  }
}

/**
 * Get the protected attributes of the model of an object
 * @param object - the object
 * @returns the names
 */
function protectedAttributes(object: any): readonly string[] {
  return object?.constructor?.WriteProtectedAttributes ?? [];
}

/**
 * Read the protected attributes of an object
 * @param object - the object
 * @returns their fingerprints, with the key of the object
 */
function stateOf(object: any): Map<string, string> {
  const state = new Map(protectedAttributes(object).map(name => [name, fingerprint(object[name])]));
  return state.set(KEY, keyOf(object));
}

/**
 * Get the stored form of an object
 * @param object - the object
 * @returns the form, empty when it cannot be made
 */
function formOf(object: any): any {
  try {
    return typeof object.toJSON === "function" ? object.toJSON() : object;
  } catch {
    return {};
  }
}

/**
 * Remember the protected attributes of an object that was just read
 * @param object - the object
 * @returns the object
 */
export function rememberProtected<T>(object: T): T {
  if (object && protectedAttributes(object).length) states.set(rawOf(object) as object, stateOf(object));
  return object;
}

/**
 * Whether a store that writes the `toJSON()` of an object holds the value of an attribute
 * @param form - what `toJSON()` gave
 * @param values - the object
 * @param name - the attribute
 * @returns false when `toJSON()` computes, seals, masks or hides it
 */
function keepsValue(form: any, values: any, name: string): boolean {
  try {
    return form[name] === values[name] || JSON.stringify(form[name]) === JSON.stringify(values[name]);
  } catch {
    return false;
  }
}

/**
 * Prepare the write of a whole object: without the protected attributes that did not change since it was read, unless
 * `toJSON()` gives another value for them
 * @param object - the object
 * @param replace - whether the whole record is replaced: an attribute that `toJSON()` hides is then removed from it
 * @returns what to write, the object itself when nothing is left out, and a function to call once it is written, with
 *   the object that holds the record
 */
export function protectedWrite<T>(object: T, replace = false): { data: T; written: (holder?: any) => void } {
  object = rawOf(object);
  const names = protectedAttributes(object);
  if (!names.length) return { data: object, written: () => {} };
  const now = stateOf(object);
  const read = states.get(object as object);
  // An object given another key is saved over another record
  const same = read?.get(KEY) === now.get(KEY) && !replace;
  const form = formOf(object);
  const kept = names.filter(name => keepsValue(form, object, name));
  // A hidden attribute is not in the write of a database: its record still holds what was read
  const untouched = names.filter(
    name => same && read!.get(name) === now.get(name) && (kept.includes(name) || !(name in form))
  );
  // Anything else is written again by the next save: the store may not hold the value of the object
  names.filter(name => !kept.includes(name) && !untouched.includes(name)).forEach(name => now.delete(name));
  return {
    data: untouched.length ? without(object, untouched) : object,
    written: (holder = object) => void states.set(rawOf(holder), now)
  };
}

/**
 * Prepare the write of some attributes of an object
 * @param object - the object
 * @returns a function to call once they are written, with the values given to the store
 */
export function protectedPatch(object: any): (patch: object) => void {
  object = rawOf(object);
  const names = protectedAttributes(object);
  if (!names.length) return () => {};
  const now = stateOf(object);
  return (given: any) => {
    const patch: any = copiedPatches.get(given) ?? given;
    const state = states.get(object) ?? new Map([[KEY, now.get(KEY)!]]);
    const form = formOf(object);
    for (const name of names.filter(name => name in patch)) {
      state.delete(name);
      // Written again by the next save when the store holds another value: a listener changed it, or `toJSON()` seals it
      if (now.get(name) === fingerprint(patch[name]) && keepsValue(form, patch, name)) {
        state.set(name, now.get(name)!);
      }
    }
    states.set(object, state);
  };
}

/**
 * Copy an object without some attributes
 * @param object - the object
 * @param names - the attributes
 * @returns an object of the same class, whose `toJSON()` is the one of the object
 */
function without(object: any, names: string[]): any {
  const omit = (values: object) => Object.fromEntries(Object.entries(values).filter(([name]) => !names.includes(name)));
  const properties: any = Object.getOwnPropertyDescriptors(object);
  names.forEach(name => delete properties[name]);
  return Object.create(Object.getPrototypeOf(object), {
    ...properties,
    // Where the accessors of a model keep the values
    [WEBDA_STORAGE]: { value: omit(object[WEBDA_STORAGE] ?? {}), enumerable: true },
    [LEFT_OUT]: { value: names },
    toJSON: { value: () => omit(typeof object.toJSON === "function" ? object.toJSON() : object) }
  });
}

/**
 * Prepare a patch for the `load()` of a stored object, in a store that keeps instances: with the stored value of the
 * protected attributes it does not have, or `load()` would set their defaults again
 * @param item - the stored object
 * @param data - the patch
 * @returns the patch
 */
export function withStoredAttributes<T>(item: any, data: T): T {
  const patch: any = data;
  if (!patch) return data;
  const leftOut: string[] | undefined = patch[LEFT_OUT];
  if (!leftOut) {
    // `load()` would take one without value as an input
    const missing = protectedAttributes(item).filter(name => !(name in patch) && item[name] !== undefined);
    return missing.length ? { ...patch, ...Object.fromEntries(missing.map(name => [name, item[name]])) } : data;
  }
  const stored = item[WEBDA_STORAGE] ?? {};
  for (const name of leftOut.filter(name => item[name] !== undefined)) {
    Object.defineProperty(patch, name, { value: item[name], enumerable: true, configurable: true });
    if (name in stored) patch[WEBDA_STORAGE][name] = stored[name];
  }
  return data;
}

/**
 * Make the next write of an object include some attributes even when they hold the value that was read, or were
 * changed without going through its editable form
 *
 * For a value that must be stored whatever another request wrote since the object was read, like a counter to clear or
 * a credential to reset.
 * @param object - the object
 * @param names - the attributes
 * @returns a function to call when they do not have to be written anymore
 */
export function markChanged(object: object, names: string[]): () => void {
  object = rawOf(object);
  // The editable form of an object does not see what is changed on the object itself, or in an object it holds
  const forget = recordChanges(
    object,
    names.map(name => [name])
  );
  const state = states.get(object);
  const read = [...(state ?? [])].filter(([name]) => names.includes(name));
  read.forEach(([name]) => state!.delete(name));
  return () => {
    forget();
    read.forEach(([name, value]) => state!.set(name, value));
  };
}

/**
 * Remember that some attributes of an object were just written another way than with `save()`
 * @param object - the object
 * @param names - the attributes
 */
export function markWritten(object: object, names: string[]): void {
  protectedPatch(object)(Object.fromEntries(names.map(name => [name, (object as any)[name]])));
}

/**
 * Whether an object with protected attributes was read from its repository, or written there
 * @param object - the object
 * @returns false for a new object
 */
export function isStored(object: object): boolean {
  return states.has(rawOf(object));
}

/**
 * Get the condition of the write of an object, set by {@link saveWhen}
 * @param object - the object
 * @returns the condition, undefined for none
 */
export function writeConditionOf(object: object): WriteCondition | undefined {
  return conditions.get(rawOf(object));
}

/**
 * Save an object only if its stored record still holds a value, in one atomic write
 *
 * It calls the `save()` of the object, so what its model adds there still runs. An object read from its repository
 * writes what changed in its editable form: when nothing changed, nothing is written and the condition is not
 * checked.
 * @param object - the object
 * @param object.save - its save method
 * @param field - attribute to check, dotted for a nested one, or a list of them
 * @param expected - value the stored record must hold, `undefined` for an absent attribute; the list of them for
 *   several attributes
 * @throws the error of the store for a condition that does not hold: nothing is written
 */
export async function saveWhen(
  object: { save(): Promise<unknown> },
  field: string | string[],
  expected: unknown
): Promise<void> {
  const target = rawOf(object);
  conditions.set(target, { field, expected });
  try {
    await object.save();
  } finally {
    conditions.delete(target);
  }
}
