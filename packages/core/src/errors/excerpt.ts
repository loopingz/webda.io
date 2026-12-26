/**
 * Default number of characters of an input that an error or a log line repeats
 */
export const MAX_EXCERPT = 256;

/**
 * Cut a string that comes from an input before it goes in an error or a log line, so their size does not depend on
 * the input
 *
 * The start is kept to locate the value, and the end because the last segments of a path are the useful ones.
 * @param value - the string
 * @param max - number of characters to keep
 * @returns the string when it is short enough, its start and its end around the number of omitted characters otherwise
 */
export function excerpt(value: string, max: number = MAX_EXCERPT): string {
  if (value.length <= max) {
    return value;
  }
  const end = Math.floor(max / 4);
  return `${value.slice(0, max - end)}...(${value.length - max} characters omitted)...${value.slice(-end)}`;
}
