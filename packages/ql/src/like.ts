import { evaluationBudget, type EvaluationBudget } from "./limits.js";

/**
 * Escape character of a `LIKE` pattern: `\%`, `\_` and `\\` are the literal `%`, `_` and `\`. A backslash before any
 * other character, or at the end of the pattern, is a literal backslash.
 */
export const LIKE_ESCAPE = "\\";

/**
 * Longest `LIKE` pattern accepted, in UTF-16 code units
 */
export const LIKE_MAX_PATTERN_LENGTH = 512;

/**
 * One element of a parsed `LIKE` pattern
 *
 * - `literal`: characters matched as they are
 * - `any`: `%`, any run of characters, empty included
 * - `one`: `_`, exactly one character (one Unicode code point)
 */
export type LikeToken = { type: "literal"; value: string } | { type: "any" } | { type: "one" };

/**
 * Error raised for a `LIKE` pattern that cannot be used
 */
export class LikePatternError extends SyntaxError {}

/**
 * Parse a `LIKE` pattern into tokens: the one reading of the pattern shared by the in-process matcher and by the
 * translations to a store's own language, so they cannot disagree on what is a wildcard.
 *
 * Consecutive `%` are one `any` token and adjacent literal characters are one `literal` token.
 *
 * @param pattern - the LIKE pattern
 * @returns the tokens
 * @throws {LikePatternError} if the pattern is longer than {@link LIKE_MAX_PATTERN_LENGTH}
 */
export function parseLikePattern(pattern: string): LikeToken[] {
  if (pattern.length > LIKE_MAX_PATTERN_LENGTH) {
    throw new LikePatternError(`LIKE pattern exceeds maximum length of ${LIKE_MAX_PATTERN_LENGTH} characters`);
  }
  const tokens: LikeToken[] = [];
  let literal = "";
  const flush = () => {
    if (literal) {
      tokens.push({ type: "literal", value: literal });
      literal = "";
    }
  };
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    const next = pattern[i + 1];
    if (char === LIKE_ESCAPE && (next === "%" || next === "_" || next === LIKE_ESCAPE)) {
      literal += next;
      i++;
    } else if (char === "%") {
      flush();
      if (tokens[tokens.length - 1]?.type !== "any") {
        tokens.push({ type: "any" });
      }
    } else if (char === "_") {
      flush();
      tokens.push({ type: "one" });
    } else {
      literal += char;
    }
  }
  flush();
  return tokens;
}

/**
 * Write a `LIKE` pattern in the pattern syntax of another engine
 *
 * @param pattern - the LIKE pattern
 * @param syntax - the engine syntax: its "any run" and "one character" wildcards, and how it writes one literal
 * character
 * @param syntax.any - the wildcard matching any run of characters
 * @param syntax.one - the wildcard matching one character
 * @param syntax.literal - returns one literal character, escaped when the engine gives it a meaning
 * @returns the pattern for the engine
 */
export function renderLikePattern(
  pattern: string,
  syntax: { any: string; one: string; literal: (char: string) => string }
): string {
  let out = "";
  for (const token of parseLikePattern(pattern)) {
    if (token.type === "any") {
      out += syntax.any;
    } else if (token.type === "one") {
      out += syntax.one;
    } else {
      for (const char of token.value) {
        out += syntax.literal(char);
      }
    }
  }
  return out;
}

/**
 * Compiled pattern: tells whether a string matches, taking the steps of its searches from the budget
 */
export type LikeMatcher = (value: string, budget: EvaluationBudget) => boolean;

/**
 * Steps of reading one character as a code point, or of looking it up
 */
const CHARACTER_STEPS = 4;

/**
 * Steps of compiling one character of a pattern
 */
const COMPILE_STEPS = 16;

/**
 * Wildcard marker of a segment element: `_`
 */
const ONE = -1;

/**
 * Code points of a string
 *
 * @param value - the string
 * @returns its code points
 */
function codePoints(value: string): number[] {
  const points: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const point = value.codePointAt(i) as number;
    points.push(point);
    if (point > 0xffff) {
      i++;
    }
  }
  return points;
}

/**
 * Finds the leftmost occurrence of a segment in a text, between two indexes: returns its index, -1 if there is none
 */
type SegmentSearch<T> = (text: T, from: number, to: number, budget: EvaluationBudget) => number;

/**
 * Search of a segment made of code points and `_` wildcards, with the Shift-And automaton: each character of the text
 * costs one pass over `ceil(segment length / 32)` words, whatever the text and the segment are.
 *
 * @param segment - code points, or {@link ONE} for `_`
 * @returns the search
 */
function wildcardSearch(segment: number[]): SegmentSearch<number[]> {
  const length = segment.length;
  const words = Math.ceil(length / 32);
  const wildcards = new Uint32Array(words);
  const masks = new Map<number, Uint32Array>();
  segment.forEach((code, index) => {
    if (code === ONE) {
      wildcards[index >>> 5] |= 1 << (index & 31);
    }
  });
  segment.forEach((code, index) => {
    if (code !== ONE) {
      let mask = masks.get(code);
      if (!mask) {
        mask = Uint32Array.from(wildcards);
        masks.set(code, mask);
      }
      mask[index >>> 5] |= 1 << (index & 31);
    }
  });
  const lastWord = (length - 1) >>> 5;
  const lastBit = 1 << ((length - 1) & 31);
  const perCharacter = CHARACTER_STEPS + words;
  return (text, from, to, budget) => {
    const reserved = Math.max(0, to - from) * perCharacter;
    budget.spend(reserved);
    const state = new Uint32Array(words);
    for (let i = from; i < to; i++) {
      const mask = masks.get(text[i]) ?? wildcards;
      let carry = 1;
      for (let w = 0; w < words; w++) {
        const word = state[w];
        state[w] = ((word << 1) | carry) & mask[w];
        carry = word >>> 31;
      }
      if (state[lastWord] & lastBit) {
        budget.refund((to - i - 1) * perCharacter);
        return i - length + 1;
      }
    }
    return -1;
  };
}

/**
 * Search of a literal segment, with the Knuth-Morris-Pratt automaton: at most two comparisons per character of the
 * text. The native string search compares a long segment again at each position on some texts.
 *
 * @param segment - the characters searched
 * @returns the search
 */
function literalSearch(segment: string): SegmentSearch<string> {
  const length = segment.length;
  // Length of the longest proper prefix of the segment ending at each of its characters
  const borders = new Uint16Array(length);
  for (let i = 1, matched = 0; i < length; i++) {
    while (matched > 0 && segment[i] !== segment[matched]) {
      matched = borders[matched - 1];
    }
    if (segment[i] === segment[matched]) {
      matched++;
    }
    borders[i] = matched;
  }
  return (text, from, to, budget) => {
    budget.spend(2 * Math.max(0, to - from));
    let matched = 0;
    for (let i = from; i < to; i++) {
      const code = text.charCodeAt(i);
      while (matched > 0 && code !== segment.charCodeAt(matched)) {
        matched = borders[matched - 1];
      }
      if (code === segment.charCodeAt(matched) && ++matched === length) {
        budget.refund(2 * (to - i - 1));
        return i - length + 1;
      }
    }
    return -1;
  };
}

/**
 * Whether a segment matches the text at a position
 *
 * @param text - the code points
 * @param at - where the segment must start
 * @param segment - code points, or {@link ONE} for `_`
 * @returns true if it matches
 */
function segmentMatchesAt(text: number[], at: number, segment: number[]): boolean {
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] !== ONE && segment[i] !== text[at + i]) {
      return false;
    }
  }
  return true;
}

/**
 * Places the segments found between two `%`, each at its leftmost position after the previous one
 *
 * @param middle - the search of each segment, with its length
 * @param text - the text
 * @param from - where the first one can start
 * @param to - where the last one must end
 * @param budget - the steps left
 * @returns true when all are found
 */
function placeSegments<T>(
  middle: { search: SegmentSearch<T>; length: number }[],
  text: T,
  from: number,
  to: number,
  budget: EvaluationBudget
): boolean {
  let position = from;
  for (const { search, length } of middle) {
    const found = search(text, position, to, budget);
    if (found === -1) {
      return false;
    }
    position = found + length;
  }
  return true;
}

/**
 * Matcher of a pattern without `_`: every segment is a plain string
 *
 * @param segments - the literal between each `%`, empty strings included
 * @returns the matcher
 */
function literalMatcher(segments: string[]): LikeMatcher {
  if (segments.length === 1) {
    return value => value === segments[0];
  }
  const first = segments[0];
  const last = segments[segments.length - 1];
  const middle = segments.slice(1, -1).map(segment => ({ search: literalSearch(segment), length: segment.length }));
  return (value, budget) =>
    value.length >= first.length + last.length &&
    value.startsWith(first) &&
    value.endsWith(last) &&
    placeSegments(middle, value, first.length, value.length - last.length, budget);
}

/**
 * Matcher of a pattern with `_`: the value is read as code points, so `_` is one character whatever its encoding
 *
 * @param segments - the code points and `_` markers between each `%`, empty segments included
 * @returns the matcher
 */
function codePointMatcher(segments: number[][]): LikeMatcher {
  const first = segments[0];
  const last = segments[segments.length - 1];
  const middle = segments.slice(1, -1).map(segment => ({ search: wildcardSearch(segment), length: segment.length }));
  const shortest = segments.reduce((total, segment) => total + segment.length, 0);
  return (value, budget) => {
    // A code point is one or two code units
    if (value.length < shortest || (segments.length === 1 && value.length > 2 * shortest)) {
      return false;
    }
    budget.spend(CHARACTER_STEPS * value.length);
    const text = codePoints(value);
    if (segments.length === 1) {
      return text.length === first.length && segmentMatchesAt(text, 0, first);
    }
    const end = text.length - last.length;
    return (
      end >= first.length &&
      segmentMatchesAt(text, 0, first) &&
      segmentMatchesAt(text, end, last) &&
      placeSegments(middle, text, first.length, end, budget)
    );
  };
}

/**
 * Compile a `LIKE` pattern into a matcher
 *
 * The match is anchored at both ends, as in SQL: `'abc'` matches only `abc`, `'%abc%'` matches a value containing
 * it. It is case-sensitive, `%` and `_` match line breaks too, and `_` is one Unicode code point. The cost of a match
 * grows with the length of the value, never with the number of ways the wildcards could be placed: each `%` segment
 * is placed at its leftmost position, once.
 *
 * @param pattern - the LIKE pattern, see {@link LIKE_ESCAPE}
 * @returns the matcher
 * @throws {LikePatternError} if the pattern is longer than {@link LIKE_MAX_PATTERN_LENGTH}
 */
export function compileLike(pattern: string): LikeMatcher {
  const tokens = parseLikePattern(pattern);
  if (!tokens.some(token => token.type === "one")) {
    const segments = [""];
    for (const token of tokens) {
      if (token.type === "literal") {
        segments[segments.length - 1] = token.value;
      } else {
        segments.push("");
      }
    }
    return literalMatcher(segments);
  }
  const segments: number[][] = [[]];
  for (const token of tokens) {
    if (token.type === "any") {
      segments.push([]);
    } else if (token.type === "one") {
      segments[segments.length - 1].push(ONE);
    } else {
      segments[segments.length - 1].push(...codePoints(token.value));
    }
  }
  return codePointMatcher(segments);
}

/**
 * Compiled matchers of the last patterns used: a filter is evaluated on many rows with the same pattern
 */
const matchers = new Map<string, LikeMatcher>();

/**
 * Number of compiled patterns kept
 */
const MATCHERS_KEPT = 256;

/**
 * Whether a string matches a `LIKE` pattern, see {@link compileLike}
 *
 * @param value - the string
 * @param pattern - the LIKE pattern
 * @param budget - the steps the match may take, by default the one of {@link evaluationBudget}
 * @returns true if the whole string matches
 * @throws {LikePatternError} if the pattern is longer than {@link LIKE_MAX_PATTERN_LENGTH}
 * @throws {QueryCostError} when the budget is spent
 */
export function likeMatch(value: string, pattern: string, budget: EvaluationBudget = evaluationBudget()): boolean {
  let matcher = matchers.get(pattern);
  // The ends of the pattern are compared with the value whatever its segments are
  budget.spend(1 + (matcher ? pattern.length >> 4 : COMPILE_STEPS * pattern.length));
  if (!matcher) {
    matcher = compileLike(pattern);
    if (matchers.size >= MATCHERS_KEPT) {
      matchers.delete(matchers.keys().next().value as string);
    }
    matchers.set(pattern, matcher);
  }
  return matcher(value, budget);
}
