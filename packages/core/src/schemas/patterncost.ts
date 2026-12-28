/**
 * A term of the patterns that are read: a character or a class, without `\p`, and its quantifier
 */
const TERM =
  /^(?:\\(?:[dwsDWS]|[^\p{L}\p{N}])|\[(?:\\(?:[dwsDWS]|[^\p{L}\p{N}])|[^\\\]])*\]|[^\\^$*+?()[\]{}|])(?:([*+?])|\{(\d+)(,?)(\d*)\})?\??/u;

/**
 * Steps for each character of the text up to which a pattern is linear
 */
const MAX_STEPS_PER_CHARACTER = 20;

/**
 * Steps for the whole text up to which a pattern that only reads its start is linear
 */
const MAX_STEPS = 1000;

/**
 * Whether a pattern is proven to take a time in proportion with the text it refuses
 *
 * Only the simple forms are read: characters and classes with their quantifiers, between `^` and `$`. The ways to match
 * a text are then the lengths that the repetitions can have, multiplied, and each way reads what has a fixed length
 * once. So the time is linear when at most one length has no limit, the start of a match being one without `^`, and when
 * the others multiply to a small number. Anything else can be linear too, but is not proven.
 * @param source - the pattern, valid
 * @returns true when it is linear
 */
export function isLinearPattern(source: string): boolean {
  const anchored = source.startsWith("^");
  let rest = source.slice(anchored ? 1 : 0).replace(/(?<=(?:^|[^\\])(?:\\\\)*)\$$/, "");
  let unlimited = anchored ? 0 : 1;
  let ways = 1;
  let length = 1;
  while (rest) {
    const [term, symbol, low, comma, high] = TERM.exec(rest) ?? [];
    if (!term) return false;
    rest = rest.slice(term.length);
    const min = low ? Number(low) : Number(symbol !== "*" && symbol !== "?");
    const max = comma ? Number(high || Infinity) : low ? min : symbol && symbol !== "?" ? Infinity : 1;
    length += Math.max(min, 1);
    if (max === Infinity) unlimited++;
    else ways *= max - min + 1;
  }
  return unlimited <= 1 && ways * length <= (unlimited ? MAX_STEPS_PER_CHARACTER : MAX_STEPS);
}

/**
 * Whether a pattern can take a time that doubles with each character of the text, as far as its form tells: it repeats a
 * group, or refers to one. Many of them are fast
 * @param source - the pattern, valid
 * @returns false when it cannot
 */
export function repeatsGroup(source: string): boolean {
  const bare = source.replace(/\\[^\dk]/gu, "_").replace(/\[(?:\\[^]|[^\]\\])*\]/g, "_");
  return /\)(?:[*+]|\{(?!1\}|0?,?1\}))|\\[1-9k]/.test(bare);
}
