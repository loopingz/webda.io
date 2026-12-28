// Same encoding as `encodePrimaryKey` / `decodePrimaryKey` of `@webda/utils`, which the browser entries cannot import

/**
 * Character introducing an escape sequence in the string form of a composite primary key
 */
const ESCAPE = "%";

/**
 * Escape sequence of one character
 * @param char - the character to escape
 * @returns `%XX` for a character below U+0100, `%uXXXX` otherwise
 */
function escapeSequence(char: string): string {
  const code = char.charCodeAt(0);
  return code < 0x100
    ? ESCAPE + code.toString(16).toUpperCase().padStart(2, "0")
    : ESCAPE + "u" + code.toString(16).toUpperCase().padStart(4, "0");
}

/**
 * Escape a field value so that it holds neither the separator nor a bare escape character
 * @param value - the field value
 * @param separator - the separator of the model
 * @returns the escaped value
 */
function escapeField(value: string, separator: string): string {
  let result = "";
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    result += char === ESCAPE || separator.includes(char) ? escapeSequence(char) : char;
  }
  return result;
}

/**
 * Serialize the field values of a composite primary key to its string form
 *
 * The values are joined with the separator. Inside a value, `%` and every character of the separator are
 * written as an escape sequence (`%25`, `%5F` for `_`), so two different keys never give the same string and
 * {@link decodePrimaryKey} returns the values exactly. A value holding neither is written unchanged.
 * @param values - the key field values, in primary key order
 * @param separator - the separator of the model
 * @returns the string form of the key
 * @throws Error when a value is missing
 */
export function encodePrimaryKey(values: readonly unknown[], separator: string = "_"): string {
  if (values.some(value => value === undefined || value === null)) {
    throw new Error("A primary key field has no value");
  }
  return values.map(value => escapeField(String(value), separator)).join(separator);
}

/**
 * Parse the string form of a composite primary key written by {@link encodePrimaryKey}
 *
 * Only the canonical form of a key is accepted: a string with another number of fields, an unknown or
 * unnecessary escape sequence is not a key.
 * @param uid - the string form of the key
 * @param count - the number of fields of the primary key
 * @param separator - the separator of the model
 * @returns the field values in primary key order, or undefined when `uid` is not the string form of a key
 */
export function decodePrimaryKey(uid: string, count: number, separator: string = "_"): string[] | undefined {
  if (typeof uid !== "string") {
    return undefined;
  }
  const parts = uid.split(separator);
  if (parts.length !== count) {
    return undefined;
  }
  const values = parts.map(part =>
    part.replace(/%u([0-9A-F]{4})|%([0-9A-F]{2})/g, (_, wide, narrow) =>
      String.fromCharCode(parseInt(wide ?? narrow, 16))
    )
  );
  return encodePrimaryKey(values, separator) === uid ? values : undefined;
}
