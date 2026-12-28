/** Maximum number of tracked rate limit keys: the oldest are dropped beyond */
const MAX_KEYS = 10_000;

/**
 * Count the attempts of a key in a window, forgetting the older ones
 * @param attempts - times of the attempts (ms) by key
 * @param key - rate limit key
 * @param now - current time
 * @param window - window (ms)
 * @returns attempts of the key in the window
 */
export function countAttempts(attempts: Map<string, number[]>, key: string, now: number, window: number): number {
  const times = attempts.get(key)?.filter(t => t > now - window) ?? [];
  if (times.length) attempts.set(key, times);
  else attempts.delete(key);
  return times.length;
}

/**
 * Record an attempt
 * @param attempts - times of the attempts (ms) by key
 * @param keys - rate limit keys
 * @param now - time of the attempt
 */
export function recordAttempt(attempts: Map<string, number[]>, keys: string[], now: number): void {
  for (const key of keys) {
    const times = attempts.get(key) ?? [];
    times.push(now);
    // Re-inserted last: the map stays ordered by last attempt
    attempts.delete(key);
    attempts.set(key, times);
  }
  while (attempts.size > MAX_KEYS) {
    attempts.delete(attempts.keys().next().value!);
  }
}
