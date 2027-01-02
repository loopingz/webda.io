import { SafeRegExp, SafeRegExpBudgetError, useLog } from "@webda/core";

/**
 * Registry entry of the origins the API keys accept
 */
export const ORIGINS_REGISTRY_ENTRY = "HawkOrigins";

/** Most patterns in the origins of a key, and in its permissions for one method */
export const MAX_PATTERNS = 16;

/** Longest `Origin` header compared: a host name has at most 253 characters */
export const MAX_ORIGIN_LENGTH = 512;

/**
 * Limits of a pattern of a key and of the URL it is tested against. A test is given up after a million steps
 * ({@link SafeRegExp}): 3 ms measured on a laptop for the costliest pattern these limits accept, which took a second
 * before the steps were counted
 */
const LIMITS = { maxPatternLength: 512, maxStates: 2000, maxLength: 2048 };

/**
 * Limits of a pattern of the origins of a key: a preflight tests them before anything is authenticated, for the keys of
 * every owner. An origin is shorter than a URL and a test is given up after 50 000 steps, 0.2 ms; a pattern such as
 * `https://([a-z0-9-]+\.)*example\.com` needs 3 000 of them on the longest origin
 */
const ORIGIN_LIMITS = { ...LIMITS, maxLength: MAX_ORIGIN_LENGTH, maxSteps: 50_000 };

/** Patterns already compiled, undefined for a refused one */
const compiled = new Map<string, SafeRegExp | undefined>();
/** Patterns whose test was given up, already reported */
const reported = new Set<string>();

/**
 * Compile a pattern of an API key. It is written by the owner of the key and tested against what any caller sends, so
 * it is evaluated in a time proportional to the value ({@link SafeRegExp}), whatever it repeats
 * @param pattern - the pattern, that must match the whole value
 * @param origin - whether it is tested against an origin, a URL otherwise
 * @returns the compiled pattern
 * @throws SafeRegExpError when the pattern is refused, with the reason
 */
export function compileKeyPattern(pattern: string, origin: boolean = false): SafeRegExp {
  return new SafeRegExp(pattern, origin ? ORIGIN_LIMITS : LIMITS);
}

/**
 * The compiled form of a stored pattern. A refused one is reported once in the logs and matches nothing: a key is
 * checked when it is written, so it was stored by a former version or outside the service
 * @param pattern - the pattern
 * @param origin - whether it is tested against an origin, a URL otherwise
 * @returns the compiled pattern, undefined when it is refused
 */
export function useKeyPattern(pattern: string, origin: boolean = false): SafeRegExp | undefined {
  const entry = `${origin ? "origin" : "url"}:${pattern}`;
  if (!compiled.has(entry)) {
    // Patterns come from the keys: the ones of deleted keys are not kept for ever
    if (compiled.size >= 10_000) {
      compiled.clear();
      reported.clear();
    }
    try {
      compiled.set(entry, compileKeyPattern(pattern, origin));
    } catch (err) {
      useLog("WARN", `An API key has a pattern that is refused and matches nothing: ${(err as Error).message}`);
      compiled.set(entry, undefined);
    }
  }
  return compiled.get(entry);
}

/**
 * Whether a stored pattern matches a value. A test that is given up matches nothing: it is reported once in the logs
 * @param pattern - the pattern
 * @param value - the origin or the URL of the request
 * @param origin - whether the value is an origin, a URL otherwise
 * @returns true when the pattern matches the whole value
 */
export function matchesKeyPattern(pattern: string, value: string, origin: boolean = false): boolean {
  try {
    return useKeyPattern(pattern, origin)?.test(value) === true;
  } catch (err) {
    if (!(err instanceof SafeRegExpBudgetError)) throw err;
    if (!reported.has(pattern)) {
      reported.add(pattern);
      useLog("WARN", `An API key has a pattern that costs too much on a request and did not match: ${err.message}`);
    }
    return false;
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
