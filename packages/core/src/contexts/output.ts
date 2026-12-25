import { types } from "node:util";

/**
 * Whether the serializer writes a value on its own: a scalar, a function, a boxed scalar, binary data
 * @param value - the value
 * @returns false for an array or an object, which can hold a model
 */
function isScalar(value: any): boolean {
  return !value || typeof value !== "object" || ArrayBuffer.isView(value) || types.isBoxedPrimitive(value);
}

/**
 * Public form of a value sent to a client, the one every transport serializes: a value with `toDTO()` (a model) is
 * replaced by its DTO, which leaves its `@serverOnly` attributes out, wherever it is in the value: in an array, an
 * object, a class instance, or what a `toDTO()` or a `toJSON()` returns. Anything else has its JSON form
 *
 * The contexts apply it to everything they write: a model never reaches a client in its stored form.
 *
 * Call it within the operation context: a DTO may depend on the caller.
 * @param value - the operation result or a streamed chunk
 * @param seen - copy of each array and object already walked: one that appears again, shared or circular, gets the same
 * copy
 * @returns the value to write
 */
export function toOperationOutput(value: any, seen: WeakMap<object, any> = new WeakMap()): any {
  if (isScalar(value)) {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  // A DTO can be a model of another class; one of the same class is already the public form
  let dto = value;
  const converted = new Set<any>();
  while (typeof dto?.toDTO === "function" && !converted.has(dto.constructor)) {
    converted.add(dto.constructor);
    dto = dto.toDTO();
  }
  if (isScalar(dto)) {
    return dto;
  }
  const json = typeof dto.toJSON === "function" ? dto.toJSON() : dto;
  if (isScalar(json)) {
    // A date, a link...: left to the serializer
    return dto;
  }
  if (json !== dto && typeof json.toDTO === "function") {
    return toOperationOutput(json, seen);
  }
  const copy: any = Array.isArray(json) ? [] : {};
  for (const source of [value, dto, json]) {
    seen.set(source, copy);
  }
  if (Array.isArray(json)) {
    for (const item of json) copy.push(toOperationOutput(item, seen));
    return copy;
  }
  for (const [key, item] of Object.entries(json)) {
    const output = toOperationOutput(item, seen);
    if (key === "__proto__") {
      // An assignment would change the prototype of the copy
      Object.defineProperty(copy, key, { value: output, enumerable: true, configurable: true, writable: true });
    } else {
      copy[key] = output;
    }
  }
  return copy;
}
