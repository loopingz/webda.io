/**
 * Registry entry of the origins the API keys accept
 */
export const ORIGINS_REGISTRY_ENTRY = "HawkOrigins";

/** Longest pattern accepted */
const MAX_PATTERN_LENGTH = 512;
/** Longest value a pattern is tested against: an origin or the URL of a request; a longer one matches nothing */
export const MAX_MATCHED_LENGTH = 512;
/** Most unbounded repetitions (`*`, `+`, `{n,}`) in a pattern: each one multiplies the cost of a value that fails */
const MAX_REPETITIONS = 3;

/**
 * A pattern written by the owner of an API key, tested against what a caller sends: the values too long to be an
 * origin or a URL are refused without being tested
 */
class BoundedRegExp extends RegExp {
  /** @override */
  test(value: string): boolean {
    return typeof value === "string" && value.length <= MAX_MATCHED_LENGTH && super.test(value);
  }
}

/**
 * Compile a pattern of an API key, anchored, unless testing it could take a time that grows out of proportion with
 * the value (ReDoS): a pattern is refused when it is too long, repeats a group (`(a|aa)+`, `(a+)*`, `(ab){2}`),
 * has a backreference, or has more than three unbounded repetitions
 * @param pattern - regex source string
 * @returns compiled anchored RegExp or undefined if unsafe
 */
export function compileSafeAnchoredRegExp(pattern: string): RegExp | undefined {
  if (typeof pattern !== "string" || pattern.length > MAX_PATTERN_LENGTH) {
    return undefined;
  }
  // Without what is escaped or in a character class: `\)+` and `[)]+` repeat one character
  const structure = pattern.replace(/\\(?:[1-9]|k<)/g, "\u0000").replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, "c");
  if (
    structure.includes("\u0000") ||
    /\)[*+{]/.test(structure) ||
    (structure.match(/[*+]|\{\d+,\}/g) ?? []).length > MAX_REPETITIONS
  ) {
    return undefined;
  }
  try {
    return new BoundedRegExp(`^(?:${pattern})$`);
  } catch {
    return undefined;
  }
}

/**
 * Hawk Credentials representation
 */
export interface HawkCredentials {
  /**
   * Unique identifier
   */
  id: string;
  /**
   * Key
   */
  key: string;
  /**
   * Algorithm
   */
  algorithm: string;
}
