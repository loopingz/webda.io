/**
 * Public form of a value sent to a client, the one every transport serializes: a value with `toDTO()` (a model) is
 * replaced by its DTO, which leaves its `@serverOnly` attributes out; arrays and plain objects (a query page, a
 * wrapper) are walked, anything else is kept as is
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
  if (!value || typeof value !== "object" || Buffer.isBuffer(value)) {
    return value;
  }
  if (typeof value.toDTO === "function") {
    return value.toDTO();
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  if (Array.isArray(value)) {
    const items: any[] = [];
    seen.set(value, items);
    for (const item of value) items.push(toOperationOutput(item, seen));
    return items;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return value;
  }
  const copy: any = {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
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
