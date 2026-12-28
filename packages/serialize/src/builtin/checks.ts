/**
 * Check a serialized list: an object with a `length` would allocate what the input does not carry
 * @param type - the type to restore
 * @param value - the serialized value
 * @returns the value
 */
export function checkArray(type: string, value: any): any[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`Invalid ${type}: an array is expected`);
  }
  return value;
}

/**
 * Check the bytes of a serialized binary value
 * @param type - the type to restore
 * @param value - the serialized value
 * @returns the value
 */
export function checkBytes(type: string, value: any): number[] {
  if (!Array.isArray(value) || !value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    throw new TypeError(`Invalid ${type}: an array of bytes is expected`);
  }
  return value;
}
