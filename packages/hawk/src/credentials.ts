import { SafeRegExp, useLog } from "@webda/core";

/**
 * Registry entry of the origins the API keys accept
 */
export const ORIGINS_REGISTRY_ENTRY = "HawkOrigins";

/** Most patterns in the origins of a key, and in its permissions for one method */
export const MAX_PATTERNS = 16;

/**
 * Limits of a pattern of a key and of the origin or URL it is tested against: one test reads at most 2000 states for
 * each of 2048 characters, a few milliseconds
 */
const LIMITS = { maxPatternLength: 512, maxStates: 2000, maxLength: 2048 };

/** Patterns already compiled, undefined for a refused one */
const compiled = new Map<string, SafeRegExp | undefined>();

/**
 * Compile a pattern of an API key. It is written by the owner of the key and tested against what any caller sends, so
 * it is evaluated in a time proportional to the value ({@link SafeRegExp}), whatever it repeats
 * @param pattern - the pattern, that must match the whole value
 * @returns the compiled pattern
 * @throws SafeRegExpError when the pattern is refused, with the reason
 */
export function compileKeyPattern(pattern: string): SafeRegExp {
  return new SafeRegExp(pattern, LIMITS);
}

/**
 * The compiled form of a stored pattern. A refused one is reported once in the logs and matches nothing: a key is
 * checked when it is written, so it was stored by a former version or outside the service
 * @param pattern - the pattern
 * @returns the compiled pattern, undefined when it is refused
 */
export function useKeyPattern(pattern: string): SafeRegExp | undefined {
  if (!compiled.has(pattern)) {
    // Patterns come from the keys: the ones of deleted keys are not kept for ever
    if (compiled.size >= 10_000) compiled.clear();
    try {
      compiled.set(pattern, compileKeyPattern(pattern));
    } catch (err) {
      useLog("WARN", `An API key has a pattern that is refused and matches nothing: ${(err as Error).message}`);
      compiled.set(pattern, undefined);
    }
  }
  return compiled.get(pattern);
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
