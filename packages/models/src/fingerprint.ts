import { withStoredForm } from "./critical.js";

let count = 0;

/**
 * Text for a value that cannot be compared
 * @returns a new text each time: the value is then seen as changed
 */
export function unreadable(): string {
  return `unreadable:${count++}`;
}

/**
 * Text that changes when a value does
 * @param value - the value
 * @returns the text; a new one each time for a value that cannot be compared, which is then written
 */
export function fingerprint(value: unknown): string {
  try {
    // The stored form: a credential that changes is a change
    return withStoredForm(
      () =>
        `${JSON.stringify(value, function rawFields(this: any, key: string, json: any): unknown {
          const raw = this[key];
          if (typeof raw === "bigint") return `${raw}n`;
          if (raw instanceof Map || raw instanceof Set) return [...raw];
          // The fields that the `toJSON()` of a nested object may leave out
          const fields = json !== raw && raw && !ArrayBuffer.isView(raw) ? Object.keys(raw) : [];
          return fields.length ? { json, fields: { ...raw } } : json;
        })}`
    );
  } catch {
    return unreadable();
  }
}
