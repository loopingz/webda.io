/**
 * Default number of characters of an input that an error or a log line repeats
 */
export const MAX_EXCERPT = 256;

/**
 * Whether a position is between the two halves of a character outside the basic plane (an emoji)
 * @param value - the string
 * @param pos - the position
 * @returns true when cutting there would leave a half character, that has no UTF-8 encoding
 */
function splitsCharacter(value: string, pos: number): boolean {
  return value.codePointAt(pos - 1)! > 0xffff;
}

/**
 * Cut a string that comes from an input before it goes in an error or a log line, so their size does not depend on
 * the input
 *
 * The start is kept to locate the value, and the end because the last segments of a path are the useful ones.
 * A character is never cut in half.
 * @param value - the string
 * @param max - number of characters to keep at most
 * @returns the string when it is short enough, its start and its end around the number of omitted characters otherwise
 */
export function excerpt(value: string, max: number = MAX_EXCERPT): string {
  if (value.length <= max) {
    return value;
  }
  const tail = Math.floor(max / 4);
  let start = max - tail;
  let end = value.length - tail;
  if (splitsCharacter(value, start)) start--;
  if (splitsCharacter(value, end)) end++;
  return `${value.slice(0, start)}...(${end - start} characters omitted)...${value.slice(end)}`;
}
