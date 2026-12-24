// jsondiffpatch marks array deltas with a `_t` key, so a document key named `_t`
// is misread as a delta marker. Keys matching `~*_t` get one more leading `~`
// before reaching jsondiffpatch (`_t` → `~_t`, `~_t` → `~~_t`), which keeps the
// mapping reversible.
const RESERVED_KEY = /^~*_t$/;
const ESCAPED_KEY = /^~+_t$/;

// jsondiffpatch reads a key on both documents (`left[name]`, `right[name]`) whichever holds it. On a plain object a
// key named like a member of `Object.prototype` (`toString`, `valueOf`, `constructor`...) is then found in a
// document that does not hold it: an addition is missed, a removal diffs a function. The documents it receives
// have no prototype, so a key is found only where it is.

/**
 * Deep-copy `value`, renaming keys with `rename` at every object level.
 * @param value - the value to copy
 * @param rename - maps an object key to its new name
 * @param prototype - prototype of the copied objects: null for a document handed to jsondiffpatch
 * @returns the copy with renamed keys
 */
function mapKeys(value: unknown, rename: (key: string) => string, prototype: object | null): unknown {
  if (Array.isArray(value)) return value.map(item => mapKeys(item, rename, prototype));
  // Only plain objects: values like Date are handled by jsondiffpatch as they are
  const proto = value && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (value !== null && typeof value === "object" && (proto === Object.prototype || proto === null)) {
    const out: Record<string, unknown> = Object.create(prototype);
    for (const [key, item] of Object.entries(value)) {
      // Never part of a versioned document: jsondiffpatch assigns the keys of a delta, and whoever copies the
      // patched document with an assignment would replace the prototype of its copy
      if (key === "__proto__") continue;
      // An own data property, whatever the key
      Object.defineProperty(out, rename(key), {
        value: mapKeys(item, rename, prototype),
        enumerable: true,
        configurable: true,
        writable: true
      });
    }
    return out;
  }
  return value;
}

/**
 * Escape the keys jsondiffpatch reserves, before diffing or patching a document.
 * @param value - the document to escape
 * @returns a copy safe to pass to jsondiffpatch: its objects have no prototype
 */
export function escapeReservedKeys(value: unknown): unknown {
  return mapKeys(value, key => (RESERVED_KEY.test(key) ? `~${key}` : key), null);
}

/**
 * Restore the keys escaped by `escapeReservedKeys`.
 * @param value - a document produced by jsondiffpatch from escaped input
 * @returns a copy with the original keys, made of plain objects
 */
export function unescapeReservedKeys(value: unknown): unknown {
  return mapKeys(value, key => (ESCAPED_KEY.test(key) ? key.slice(1) : key), Object.prototype);
}
