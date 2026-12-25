import { stripServerOnly } from "./visibility.js";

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
function resolveForm(
  value: any,
  key: string,
  self: any,
  seen: WeakMap<object, any>
): { result: any } | { form: any; owner?: any } {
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
  /**
   * Convert a value
   * @param source - the value
   * @param key - the key it is under
   * @returns its public form
   */
  const convert = (source: any, key: string): any => {
    const resolved = resolveForm(source, key, self, seen);
    if ("result" in resolved) {
      return resolved.result;
    }
    const { form, owner } = resolved;
    if (Array.isArray(form)) {
      const items: any[] = [];
      seen.set(source, items);
      for (let i = 0; i < form.length; i++) items.push(convert(form[i], String(i)));
      return items;
    }
    const copy: any = {};
    // Before it is filled: a circular reference gets it
    seen.set(source, copy);
    for (const name of Object.keys(form)) {
      const item = convert(form[name], name);
      if (name === "__proto__") {
        // An assignment would change the prototype of the copy
        Object.defineProperty(copy, name, { value: item, enumerable: true, configurable: true, writable: true });
      } else {
        copy[name] = item;
      }
    }
    const serverOnly = owner?.constructor?.Metadata?.Schemas?.ServerOnly;
    if (serverOnly) {
      owned.push([copy, serverOnly]);
    }
    return copy;
  };
  const result = convert(value, "");
  // Once every copy is filled: a circular one is reached before
  const visited = new WeakMap<object, Set<any>>();
  for (const [copy, serverOnly] of owned) {
    stripServerOnly(copy, serverOnly, serverOnly, visited);
  }
  return result;
}
