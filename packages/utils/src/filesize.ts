/**
 * Represents a file size that can be created from a number of bytes or a human-readable string.
 *
 * @type number | string
 *
 * Supported inputs:
 * - Numeric bytes: `1024`
 * - Strings with units: `"1 KB"`, `"1MB"`, `"10M"`, `"1.5 GB"`
 * - Shorthand unit suffixes: `K`, `M`, `G`, `T`, `P`
 * - Octet aliases (translated to `B`): `O`, `KO`, `MO`, `GO`, `TO`, `PO`
 *
 * Output formatting chooses the most suitable unit and prints with 0 decimals for values >= 100,
 * otherwise 2 decimals.
 */
export class FileSize {
  /**
   * Value
   */
  value: number;
  /**
   * Create a FileSize.
   * @WebdaAutoSetter
   * @param value Bytes as a number, a unit string (e.g. `"10M"`, `"10 MB"`), or an existing FileSize.
   */
  constructor(value: number | string | FileSize) {
    if (value instanceof FileSize) {
      this.value = value.value;
      return;
    }
    if (typeof value === "number") {
      this.value = value;
      return;
    }
    // Also manage octet
    const trimmed = value.trim().replace(/o+/gi, "B").toUpperCase();
    const match = /^([0-9]+(?:\.[0-9]+)?|\.[0-9]+)\s*(B|KB?|MB?|GB?|TB?|PB?)?$/i.exec(trimmed);
    if (!match) {
      throw new Error(`Invalid file size: ${value}`);
    }
    const num = parseFloat(match[1]);
    const unit = (match[2] || "B").toUpperCase();
    const factor = {
      B: 1,
      K: 1024,
      KB: 1024,
      M: 1024 ** 2,
      MB: 1024 ** 2,
      G: 1024 ** 3,
      GB: 1024 ** 3,
      T: 1024 ** 4,
      TB: 1024 ** 4,
      P: 1024 ** 5,
      PB: 1024 ** 5
    }[unit];
    /* v8 ignore start */
    if (factor === undefined) {
      throw new Error(`Invalid file size: ${value}`);
    }
    /* v8 ignore stop */
    this.value = Math.round(num * factor);
  }

  /**
   * Primitive numeric representation returns the number of bytes.
   * @returns Bytes as a number.
   */
  valueOf() {
    return this.value;
  }

  /**
   * Format bytes using the most suitable unit with a fixed precision.
   * @returns Human readable size string like `"1.23 MB"`.
   */
  toString(): string {
    const units = [
      { name: "B", factor: 1 },
      { name: "KB", factor: 1024 },
      { name: "MB", factor: 1024 ** 2 },
      { name: "GB", factor: 1024 ** 3 },
      { name: "TB", factor: 1024 ** 4 },
      { name: "PB", factor: 1024 ** 5 }
    ];
    let chosen = units[0];
    for (const u of units) {
      if (this.value >= u.factor) chosen = u;
      else break;
    }
    const val = this.value / chosen.factor;
    return `${val.toFixed(val >= 100 ? 0 : 2)} ${chosen.name}`;
  }

  /**
   * Allow implicit conversion to string or number depending on the hint.
   *
   * @param hint - Coercion hint: `"string"` returns a formatted size string, otherwise returns the raw byte count.
   * @returns A formatted string (e.g. `"1.23 MB"`) or the numeric byte count.
   */
  [Symbol.toPrimitive](hint: "number" | "string" | "default") {
    if (hint === "string") return this.toString();
    return this.valueOf();
  }
}
