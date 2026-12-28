/** A model without metadata */
export class Row {
  uuid: string;
  [key: string]: any;
  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    Object.assign(this, data);
  }
}

/** Parent and child models sharing one table */
export class Animal extends Row {
  static Metadata = { Identifier: "Test/Animal", Subclasses: [] as any[] };
}
export class Dog extends Animal {
  static Metadata = { Identifier: "Test/Dog", Subclasses: [] as any[] };
}
export class Cat extends Animal {
  static Metadata = { Identifier: "Test/Cat", Subclasses: [] as any[] };
}
Animal.Metadata.Subclasses.push(Dog, Cat);

/** Two unrelated models sharing a table */
export class AggA extends Row {
  static Metadata = { Identifier: "Test/AggA", Subclasses: [] as any[] };
}
export class AggB extends Row {
  static Metadata = { Identifier: "Test/AggB", Subclasses: [] as any[] };
}

/** Rows covering numbers, booleans, strings, missing fields, nulls and type mismatches */
export const PARITY_ROWS = [
  { uuid: "r1", n: 1, s: "x", b: true, tags: ["x", 1] },
  { uuid: "r2", n: 5, s: "abc", b: false, tags: ["y"] },
  { uuid: "r3" },
  { uuid: "r4", n: "abc", s: 1, b: "true", tags: "x" },
  { uuid: "r5", s: null }
];
/** Queries whose results must be the same on every store */
export const PARITY_QUERIES = [
  "n < 2",
  "n <= 1",
  "n = 1",
  "n != 1",
  "n > 1",
  "n >= 5",
  "n IN [1, 5]",
  "n = 'abc'",
  "b = TRUE",
  "b = FALSE",
  "b != TRUE",
  "s = 'x'",
  "s != 'x'",
  "s = 1",
  "s LIKE 'a%'",
  "s IS NULL",
  "n IS NOT NULL",
  "tags CONTAINS 'x'",
  "n < 2 OR b = TRUE"
];

/** Values a LIKE must read the same in memory and on every SQL engine */
export const LIKE_PARITY_VALUES: (string | number | boolean)[] = [
  "",
  "a",
  "b",
  "ab",
  "abc",
  "ABC",
  "aab",
  "aaa",
  "abab",
  "xabcx",
  "admin",
  "not-admin-at-all",
  "/users/42/x",
  "/evil/users/42/x",
  "a\nb",
  "a%b",
  "a_b",
  "a\\b",
  "a\\",
  "\\",
  "%",
  "_",
  "100%",
  "1000",
  "*",
  "?",
  "[",
  "[a]",
  "a]b",
  "a*b",
  "a?b",
  "it's",
  "a!b",
  "!",
  'say "hi"',
  "été",
  "😀",
  "a😀c",
  "😀😀",
  13,
  1.5,
  true
];

const LIKE_WRITTEN_PATTERNS = [
  "",
  "%",
  "%%",
  "_",
  "__",
  "___",
  "a",
  "abc",
  "ABC",
  "a%",
  "%a",
  "%a%",
  "a%a",
  "a%b",
  "ab%bc",
  "%ab%ab%",
  "a_c",
  "a_b",
  "_b_",
  "%_",
  "_%",
  "_%_",
  "%_b_%",
  "admin",
  "%admin%",
  "/users/42/%",
  "a\\%b",
  "a\\_b",
  "a\\\\b",
  "a\\\\",
  "a\\b",
  "\\\\",
  "\\\\%",
  "\\%",
  "\\_",
  "100\\%",
  "100%",
  "100!%",
  "a!_b",
  "!",
  "*",
  "?",
  "[",
  "[a]",
  "[%]",
  "a]b",
  "a*b",
  "a?b",
  "it's",
  "%'%",
  '%"%',
  "ét_",
  "😀",
  "a_c",
  "😀_",
  "1_",
  "1%",
  "1.5",
  "tr%",
  "true"
];

/**
 * Generated LIKE patterns: a fixed sequence, the same on every run
 * @param count - how many patterns
 * @returns the patterns
 */
function generatedLikePatterns(count: number): string[] {
  let seed = 4242;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const alphabet = ["a", "b", "%", "_", "\\", "a", "%", "*", "[", "😀", "'", "!"];
  return Array.from({ length: count }, () =>
    Array.from({ length: random(7) }, () => alphabet[random(alphabet.length)]).join("")
  );
}

/** LIKE patterns whose matches must be the same in memory and on every SQL engine */
export const LIKE_PARITY_PATTERNS = [...LIKE_WRITTEN_PATTERNS, ...generatedLikePatterns(400)];
