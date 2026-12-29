/**
 * Read the comments of a source file, character by character: the work is proportional to the length of the text, whatever
 * it holds. A regular expression matching a sequence of comments is not: `//` can start a comment or be in one.
 */
import { isLineBreak, isWhiteSpaceLike } from "typescript/ast/scanner";

/** A documentation comment: positions in the text. */
export interface DocumentationComment {
  /** Its first character */
  start: number;
  /** After its last character */
  end: number;
}

/**
 * The parts of a comment where the compiler reads no tag: a block of code, a code span (up to the end of the line when it
 * is not closed) and a link.
 */
const QUOTED = /```[^]*?(?:```|$)|`[^`\n]*`?|\{@link(?:code|plain)?\b[^}]*\}?/g;

/** The tags deciding who sees an attribute, or writes it. */
const VISIBILITY_TAG = /@(serverOnly|critical|readOnly|readonly|SchemaIgnore)(?![\w$-])/g;

/** A word of a declaration: a modifier or a name. */
const WORD = /[\w$]+/y;

/**
 * Skip the spaces and the line breaks.
 * @param text - the text
 * @param pos - where to start
 * @returns the position of the next character
 */
function skipSpaces(text: string, pos: number): number {
  while (isWhiteSpaceLike(text.charCodeAt(pos))) pos++;
  return pos;
}

/**
 * Skip a comment.
 * @param text - the text
 * @param pos - the start of the comment
 * @returns its end, the one of the text when it is not closed
 */
function skipComment(text: string, pos: number): number {
  if (text.startsWith("//", pos)) {
    while (pos < text.length && !isLineBreak(text.charCodeAt(pos))) pos++;
    return pos;
  }
  const close = text.indexOf("*/", pos + 2);
  return close < 0 ? text.length : close + 2;
}

/**
 * Whether there are only spaces between the start of a line and a position.
 * @param text - the text
 * @param pos - the position
 * @returns true when there are
 */
export function isFirstOnLine(text: string, pos: number): boolean {
  while (isWhiteSpaceLike(text.charCodeAt(pos - 1))) {
    if (text[--pos] === "\n") return true;
  }
  return false;
}

/**
 * The documentation comments of a part of a file.
 * @param text - the text of the file
 * @param from - start of the part
 * @param to - end of the part
 * @returns the comments, in order
 */
export function documentationComments(text: string, from: number, to: number): DocumentationComment[] {
  const part = text.slice(from, to);
  const comments: DocumentationComment[] = [];
  let start = part.indexOf("/**");
  while (start >= 0) {
    const end = skipComment(part, start);
    // `/**/` is an empty ordinary comment
    if (end > start + 4) comments.push({ start: from + start, end: from + end });
    start = part.indexOf("/**", end);
  }
  return comments;
}

/**
 * Prepare the search, after the comments of a file, of another documentation comment with only spaces and ordinary
 * comments between them: it is the documentation, and the text before it can be prose.
 *
 * The comments inside a line comment, or at the end of one line, are all followed by the same ones: these are read once.
 * @param text - the text of the file
 * @returns a function telling whether there is one after a position, the end of a comment
 */
export function documentedAgainIn(text: string): (pos: number) => boolean {
  // The answer after each line comment read, by its end
  const answers = new Map<number, boolean>();
  // The last line comment read
  let line = { start: 0, end: 0 };
  return pos => {
    const ends: number[] = [];
    let documented: boolean | undefined;
    while (documented === undefined) {
      pos = skipSpaces(text, pos);
      if (text.startsWith("//", pos)) {
        if (pos < line.start || pos >= line.end) line = { start: pos, end: skipComment(text, pos) };
        pos = line.end;
        documented = answers.get(pos);
        ends.push(pos);
      } else if (text.startsWith("/*", pos) && text[pos + 2] !== "*") {
        pos = skipComment(text, pos);
      } else {
        documented = text.startsWith("/**", pos);
      }
    }
    for (const end of ends) answers.set(end, documented);
    return documented;
  };
}

/**
 * Whether an attribute in an ordinary comment comes after a comment: the one it documents.
 * @param text - the text of the file
 * @param pos - the end of the comment
 * @returns true when there is one
 */
export function documentsCommentedAttribute(text: string, pos: number): boolean {
  pos = skipSpaces(text, pos);
  if (!text.startsWith("//", pos) && (!text.startsWith("/*", pos) || text[pos + 2] === "*")) return false;
  pos = skipSpaces(text, pos + 2);
  for (;;) {
    // A quoted or a computed name has no modifier after it
    const quoted = /["'[]/.test(text.charAt(pos));
    WORD.lastIndex = quoted ? pos + 1 : pos;
    if (!WORD.test(text)) return false;
    const end = WORD.lastIndex;
    let next = skipSpaces(text, /["'\]]/.test(text.charAt(end)) ? end + 1 : end);
    if (/[?!]/.test(text.charAt(next))) next = skipSpaces(text, next + 1);
    if (/[:=;(]/.test(text.charAt(next))) return true;
    pos = skipSpaces(text, end);
    if (quoted || pos === end) return false;
  }
}

/**
 * The first visibility tag of a documentation comment.
 * @param comment - the comment
 * @param leading - only read the tags first on a line. Otherwise, like the compiler, anywhere after a space, even in the
 * middle of a line
 * @returns the name of the tag, undefined without one
 */
export function visibilityTag(comment: string, leading: boolean): string | undefined {
  const text = comment.replace(QUOTED, "`");
  for (const { index, 1: tag } of text.matchAll(VISIBILITY_TAG)) {
    let pos = index;
    if (leading) {
      while (text[pos - 1] === " " || text[pos - 1] === "\t") pos--;
      while (text[pos - 1] === "*") pos--;
      // After the slash opening the comment
      if (pos === 1 || isFirstOnLine(text, pos)) return tag;
    } else if (
      pos === "/**".length ||
      isWhiteSpaceLike(text.charCodeAt(pos - 1)) ||
      (text[pos - 1] === "*" && isFirstOnLine(text, pos - 1))
    ) {
      return tag;
    }
  }
  return undefined;
}
