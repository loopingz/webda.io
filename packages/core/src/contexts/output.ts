/**
 * Public form of a value sent to a client, the one every transport serializes: a value with `toDTO()` (a model) is
 * replaced by its DTO, which leaves its `@serverOnly` attributes out; arrays and plain objects (a query page, a
 * wrapper) are walked, anything else is kept as is
 *
 * The contexts apply it to everything they write: a model never reaches a client in its stored form.
 *
 * Call it within the operation context: a DTO may depend on the caller.
 * @param value - the operation result or a streamed chunk
 * @param seen - objects already walked, a circular reference is left to the serializer
 * @returns the value to write
 */
export function toOperationOutput(value: any, seen: WeakSet<object> = new WeakSet()): any {
  if (!value || typeof value !== "object" || Buffer.isBuffer(value)) {
    return value;
  }
  if (typeof value.toDTO === "function") {
    return value.toDTO();
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map(item => toOperationOutput(item, seen));
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toOperationOutput(item, seen)]));
}
