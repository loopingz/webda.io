/**
 * Registry entry of the origins the API keys accept
 */
export const ORIGINS_REGISTRY_ENTRY = "HawkOrigins";

/**
 * Reject regular expressions that are overly long or contain nested quantifiers (ReDoS)
 * @param pattern - regex source string
 * @returns compiled anchored RegExp or undefined if unsafe
 */
export function compileSafeAnchoredRegExp(pattern: string): RegExp | undefined {
  if (typeof pattern !== "string" || pattern.length > 512 || /\([^()]*[+*?][^()]*\)[+*?{]/.test(pattern)) {
    return undefined;
  }
  return new RegExp(`^(?:${pattern})$`);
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
