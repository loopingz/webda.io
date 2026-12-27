import { describe, expect, it } from "vitest";
import {
  documentationComments,
  documentedAgainIn,
  documentsCommentedAttribute,
  isFirstOnLine,
  visibilityTag
} from "./comments.ts";

/**
 * Count the characters read by a function: one by one, or by a search.
 * @param run - what to run
 * @returns the count
 */
function charactersRead(run: () => unknown): number {
  const { charCodeAt, indexOf } = String.prototype;
  let count = 0;
  String.prototype.charCodeAt = function countedCharCodeAt(position: number) {
    count++;
    return charCodeAt.call(this, position);
  };
  String.prototype.indexOf = function countedIndexOf(search: string, position: number = 0) {
    const found = indexOf.call(this, search, position);
    count += (found < 0 ? this.length : found + search.length) - position;
    return found;
  };
  try {
    run();
  } finally {
    Object.assign(String.prototype, { charCodeAt, indexOf });
  }
  return count;
}

/**
 * Read the comments of a text in every way.
 * @param text - the text
 * @returns the visibility tags found
 */
function readAll(text: string): (string | undefined)[] {
  const isDocumentedAgain = documentedAgainIn(text);
  return documentationComments(text, 0, text.length).map(({ start, end }) => {
    isFirstOnLine(text, start);
    documentsCommentedAttribute(text, end);
    return visibilityTag(text.slice(start, end), isDocumentedAgain(end));
  });
}

describe("the comments of a source file", () => {
  it.each([
    ["// in a line comment", "//"],
    ["/ in a line comment", "/"],
    ["line comments", "//\n"],
    ["ordinary comments", "/**/"],
    ["words in a line comment", "a "],
    ["spaces", " "],
    ["empty lines", "\n"],
    ["asterisks", "*"],
    ["documentation comments", "/** a */\n"],
    ["commented attributes", "/** a */ // b c\n"],
    ["documentation comments before a line comment", "/** a *///"],
    ["documentation comments in line comments", "// /** a */\n"],
    ["documentation comments between ordinary ones", "/** a *//* b */"],
    ["documentation comments in lines of comments", "/** a *//* b *///\n// /** c */ /* d */ //\n"]
  ])("are read in a time proportional to their length: %s", (_name, unit) => {
    const text = (length: number) =>
      `/** @serverOnly */ //${unit.repeat(length / unit.length)}\n/** ${"\n".repeat(length / 10)}*/`;
    const [half, whole] = [500_000, 1_000_000].map(length => charactersRead(() => readAll(text(length))));
    expect(whole).toBeGreaterThan(1_000_000);
    expect(whole).toBeLessThan(half * 2.1);
    expect(whole).toBeLessThan(10_000_000);
  });

  it("are found between two positions", () => {
    const text = "/** a */ /* b */ /**/ /** c */ /***/ // d\n/** open";
    const read = (from: number, to: number) =>
      documentationComments(text, from, to).map(({ start, end }) => text.slice(start, end));
    expect(read(0, text.length)).toEqual(["/** a */", "/** c */", "/***/", "/** open"]);
    expect(read(1, 30)).toEqual(["/** c */"]);
  });

  it("are followed by another documentation", () => {
    for (const text of [" /** a */", "/* b */ // c\n\n/** a */", "// /* b\r\n/** a */"]) {
      expect(documentedAgainIn(text)(0), text).toBe(true);
    }
    for (const text of ["", " a /** b */", "/* b */ a; /* c */ /** d */", "// /** b */", "/* open"]) {
      expect(documentedAgainIn(text)(0), text).toBe(false);
    }
  });

  it("are followed by the same comments on one line, or in line comments", () => {
    for (const [text, expected] of [
      ["/** a *///** b *///\n// c", [false, false]],
      ["/** a *///** b *///\n/** c */", [true, true, false]],
      ["/** a */\n// /** b */ d\n// /** c */\n/* e */ f", [false, false, false]],
      ["/** a */\n// /** b */\n// /** c */ // d\n/** e */", [true, true, true, false]],
      ["// /** a */ /* b\n// c */ // d\n/** e */", [true, false]],
      ["/** a */ // b\nc; /** d */ // e\n/** f */", [false, true, false]]
    ] as const) {
      const isDocumentedAgain = documentedAgainIn(text);
      expect(
        documentationComments(text, 0, text.length).map(({ end }) => isDocumentedAgain(end)),
        text
      ).toEqual(expected);
    }
  });

  it("document a commented attribute", () => {
    for (const text of [
      "// a: string",
      "\n  // private readonly a?: string;",
      "/* a = 1 */",
      '// "a" : 1',
      "// [a]!: 1",
      "// a b\n c ("
    ]) {
      expect(documentsCommentedAttribute(text, 0), text).toBe(true);
    }
    for (const text of ["a: string", "/** a: string */", "// some words", '// "a" b: 1', "// - a", "/ a: 1", ""]) {
      expect(documentsCommentedAttribute(text, 0), text).toBe(false);
    }
  });

  it("are first on a line", () => {
    expect(isFirstOnLine("a;\n \t/** b */", 5)).toBe(true);
    expect(isFirstOnLine("a; /** b */", 3)).toBe(false);
    expect(isFirstOnLine("  /** b */", 2)).toBe(false);
  });

  it("hold a tag, first on a line or not", () => {
    for (const [comment, anywhere, leading] of [
      ["/** @readOnly */", "readOnly", "readOnly"],
      ["/**@readOnly*/", "readOnly", "readOnly"],
      ["/****\t@readOnly */", "readOnly", "readOnly"],
      ["/****@readOnly */", undefined, "readOnly"],
      ["/**\n *@readonly */", "readonly", "readonly"],
      ["/**\n\n@readonly */", "readonly", "readonly"],
      ["/** a *@readonly */", undefined, undefined],
      ["/** a @readonly\n * @serverOnly */", "readonly", "serverOnly"],
      ["/** a @readonly */", "readonly", undefined],
      ["/** `@readonly` @readonlyish */", undefined, undefined]
    ] as const) {
      expect([visibilityTag(comment, false), visibilityTag(comment, true)], comment).toEqual([anywhere, leading]);
    }
  });
});
