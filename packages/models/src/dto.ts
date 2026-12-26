import { stripServerOnly, type VisitedSchemas } from "./visibility.js";

/**
 * Models a public form can go through, one after the other (the versions of a document...), before the conversion is
 * refused: only a `toDTO()` that creates a new model each time needs more
 */
const MAX_DTO_HOPS = 1000;

/** The `toDTO()` of the models that do not override it */
let defaultDTO: unknown;

/**
 * Tell which `toDTO()` is the default one: a model with it is its own public form, and is converted without calling it
 * @param method - `Model.prototype.toDTO`
 */
export function setDefaultDTO(method: unknown): void {
  defaultDTO = method;
}

/**
 * Whether the serializer writes a value on its own, without reaching a model: a scalar, a function, binary data, a
 * boxed scalar
 * @param value - the value
 * @returns false for an array or an object to walk
 */
function isLeaf(value: any): boolean {
  return (
    !value ||
    typeof value !== "object" ||
    ArrayBuffer.isView(value) ||
    value instanceof String ||
    value instanceof Number ||
    value instanceof Boolean
  );
}

/**
 * Follow a value to the object that is its public form, before the objects this one holds are converted
 *
 * - a `toDTO()` returning another object with a `toDTO()` hands over to it: its own `toDTO()` is called too, whatever
 *   its class;
 * - an object is its own public form when it has the default `toDTO()`, or returns itself from it (`self`);
 * - the JSON form is read as the serializer does, with `toJSON()`; a model it returns is converted too.
 * @param value - the value
 * @param key - the key it is under, given to `toJSON()`
 * @param self - the object already known as its own public form, if any
 * @param seen - the copies already made
 * @returns the form to walk and the model it is the attributes of, if any; or the `result` when there is nothing to walk
 * @throws Error when the public form is still another model after {@link MAX_DTO_HOPS} of them
 */
function resolveForm(value: any, key: string, self: any, seen: WeakMap<object, any>): Step {
  let current = value;
  for (let hops = 0; hops <= MAX_DTO_HOPS; hops++) {
    if (isLeaf(current)) {
      // A function is not JSON. Kept, a toJSON() would run on the copy and could return the original
      return { result: typeof current === "function" ? undefined : current };
    }
    if (seen.has(current)) {
      return { result: seen.get(current) };
    }
    const isModel = typeof current.toDTO === "function";
    if (isModel && current !== self && current.toDTO !== defaultDTO) {
      const dto = current.toDTO();
      if (dto !== current) {
        current = dto;
        continue;
      }
    }
    const json = typeof current.toJSON === "function" ? current.toJSON(key) : current;
    if (isLeaf(json)) {
      // A date is left to the serializer
      return { result: current instanceof Date ? current : json };
    }
    if (json === current || typeof json.toDTO !== "function") {
      return { form: json, owner: isModel ? current : undefined };
    }
    current = json;
  }
  throw new Error(
    `The public form of ${value.constructor?.name ?? "an object"} is always another model: its toDTO() must return ` +
      "plain data ({ ...super.toDTO() }) or itself, not a new model"
  );
}

/** What a walk makes of a value: a `result` when there is nothing to walk, or the `form` whose content is copied */
type Step = { result: any } | { form: any; owner?: any };

/**
 * Copy a value and all it holds, in the order of the serializer. The objects being copied are in a list and not in the
 * call stack, whose size depends on the platform: the depth is the one of the data.
 * @param value - the value
 * @param read - what to make of each value, given the key it is under
 * @param started - called with each object that is copied, before its copy is filled
 * @param filled - called with each object, once its copy is filled
 * @param assign - sets an item of a copy
 * @returns the copy
 */
function walk(
  value: any,
  read: (source: any, key: string) => Step,
  started: (source: any, copy: any) => void,
  filled: (source: any, copy: any, owner?: any) => void,
  assign: (copy: any, name: string, item: any) => void
): any {
  const filling: { source: any; form: any; copy: any; names?: string[]; next: number; owner?: any }[] = [];
  /**
   * Convert a value, or start its copy when it holds other ones
   * @param source - the value
   * @param key - the key it is under
   * @returns the result, filled later when it was added to `filling`
   */
  const start = (source: any, key: string): any => {
    const step = read(source, key);
    if ("result" in step) {
      return step.result;
    }
    const { form, owner } = step;
    const isArray = Array.isArray(form);
    const copy: any = isArray ? [] : {};
    started(source, copy);
    filling.push({ source, form, copy, names: isArray ? undefined : Object.keys(form), next: 0, owner });
    return copy;
  };
  const result = start(value, "");
  while (filling.length) {
    const current = filling[filling.length - 1];
    const { source, form, copy, names, owner } = current;
    if (current.next < (names ?? form).length) {
      const index = current.next++;
      const name = names ? names[index] : String(index);
      assign(copy, name, start(form[name], name));
    } else {
      filling.pop();
      filled(source, copy, owner);
    }
  }
  return result;
}

/**
 * Set an attribute of a copy, or an item of an array
 * @param copy - the copy
 * @param name - the attribute, or the index
 * @param item - its value
 */
function setItem(copy: any, name: string, item: any): void {
  if (name === "__proto__") {
    // An assignment would change the prototype of the copy
    Object.defineProperty(copy, name, { value: item, enumerable: true, configurable: true, writable: true });
  } else {
    copy[name] = item;
  }
}

/**
 * Public form of a value: a copy of its JSON form in which every model, wherever it is (in an array, an object, a class
 * instance, another model, or what a `toDTO()` or a `toJSON()` returns), is replaced by its `toDTO()`
 *
 * A model with the default `toDTO()`, or whose `toDTO()` returns the model itself, is written without its `@serverOnly`
 * attributes. Dates and binary data are kept, and functions are left out as the serializer does.
 * @param value - the value, never modified
 * @returns the copy; a circular reference is circular in it too
 * @throws Error when a `toDTO()` never ends on plain data
 */
export function toPublicForm(value: any): any {
  return convertToPublicForm(value);
}

/**
 * Public form of a value ({@link toPublicForm}), or of a model from its own `toDTO()`
 * @param value - the value, never modified
 * @param self - an object to write as its own public form, without calling its `toDTO()`
 * @returns the copy
 * @throws Error when a `toDTO()` never ends on plain data
 */
export function convertToPublicForm(value: any, self?: any): any {
  const seen = new WeakMap<object, any>();
  const owned: [any, any][] = [];
  const result = walk(
    value,
    (source, key) => resolveForm(source, key, self, seen),
    // Before it is filled: a circular reference gets it
    (source, copy) => seen.set(source, copy),
    (_source, copy, owner) => {
      const serverOnly = !Array.isArray(copy) && owner?.constructor?.Metadata?.Schemas?.ServerOnly;
      if (serverOnly) {
        owned.push([copy, serverOnly]);
      }
    },
    setItem
  );
  // Once every copy is filled: a circular one is reached before
  const visited: VisitedSchemas = new WeakMap();
  for (const [copy, serverOnly] of owned) {
    stripServerOnly(copy, serverOnly, serverOnly, visited);
  }
  return result;
}

/**
 * What `JSON.parse(JSON.stringify(value))` gives for a public form, at any depth: `JSON.stringify` uses the call stack
 * @param value - a public form, from {@link convertToPublicForm}
 * @returns its JSON data
 * @throws TypeError when it is circular, or holds a BigInt
 */
export function toJSONData(value: any): any {
  // The objects that hold the current one: an object met again elsewhere is copied again
  const holders = new Set<object>();
  return walk(
    value,
    source => {
      const isObject = source !== null && typeof source === "object";
      if (isObject && (Array.isArray(source) || Object.getPrototypeOf(source) === Object.prototype)) {
        if (holders.has(source)) {
          throw new TypeError("Converting circular structure to JSON");
        }
        return { form: source };
      }
      if (typeof source === "string" || typeof source === "boolean") {
        return { result: source };
      }
      // A date, binary data, a number that may not be finite...
      const text = JSON.stringify(source);
      return { result: text === undefined ? undefined : JSON.parse(text) };
    },
    source => holders.add(source),
    source => holders.delete(source),
    (copy, name, item) => {
      if (Array.isArray(copy)) {
        copy.push(item ?? null);
      } else if (item !== undefined) {
        setItem(copy, name, item);
      }
    }
  );
}
