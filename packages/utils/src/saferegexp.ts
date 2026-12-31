/**
 * A pattern that {@link SafeRegExp} does not evaluate: its message says what to change
 */
export class SafeRegExpError extends Error {}

/**
 * Limits of a {@link SafeRegExp}
 */
export interface SafeRegExpOptions {
  /**
   * Longest pattern accepted
   * @default 1024
   */
  maxPatternLength?: number;
  /**
   * Most states the compiled pattern can have: a bounded repetition counts once per repetition (`a{1,50}` is 100)
   * @default 5000
   */
  maxStates?: number;
  /**
   * Longest value tested: a longer one is refused without being read
   * @default 2048
   */
  maxLength?: number;
}

/** Ranges of character codes, both ends included */
type Ranges = [number, number][];

/** Node of a parsed pattern */
type Node =
  | { type: "set"; ranges: Ranges; negated: boolean }
  | { type: "start" | "end" }
  | { type: "sequence" | "choice"; nodes: Node[] }
  | { type: "repeat"; node: Node; min: number; max: number };

const DIGITS: Ranges = [[48, 57]];
const WORDS: Ranges = [
  [48, 57],
  [65, 90],
  [95, 95],
  [97, 122]
];
const SPACES: Ranges = [
  [9, 13],
  [32, 32],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff]
];
/** What `.` refuses */
const LINE_ENDS: Ranges = [
  [10, 10],
  [13, 13],
  [0x2028, 0x2029]
];
/** The escapes that stand for a set of characters, or for one that cannot be typed */
const ESCAPES: Record<string, { ranges: Ranges; negated: boolean }> = {
  d: { ranges: DIGITS, negated: false },
  D: { ranges: DIGITS, negated: true },
  w: { ranges: WORDS, negated: false },
  W: { ranges: WORDS, negated: true },
  s: { ranges: SPACES, negated: false },
  S: { ranges: SPACES, negated: true },
  t: { ranges: [[9, 9]], negated: false },
  n: { ranges: [[10, 10]], negated: false },
  v: { ranges: [[11, 11]], negated: false },
  f: { ranges: [[12, 12]], negated: false },
  r: { ranges: [[13, 13]], negated: false }
};

/** Instruction: read one character of a set */
const CHAR = 0;
/** Instruction: continue at two places */
const SPLIT = 1;
/** Instruction: continue elsewhere */
const JUMP = 2;
/** Instruction: continue at the start of the value only */
const START = 3;
/** Instruction: continue at the end of the value only */
const END = 4;
/** Instruction: the value is accepted when it is read whole */
const MATCH = 5;

/**
 * Reads a pattern into nodes
 */
class Parser {
  /** Position in the pattern */
  protected position = 0;

  /**
   * Read a pattern
   * @param source - the pattern
   */
  constructor(protected source: string) {}

  /**
   * Refuse the pattern
   * @param reason - what is refused
   * @throws SafeRegExpError always
   */
  protected fail(reason: string): never {
    throw new SafeRegExpError(`${reason} at position ${this.position} of '${this.source}'`);
  }

  /**
   * Read the whole pattern
   * @returns its node
   */
  parse(): Node {
    const node = this.choice();
    if (this.position < this.source.length) this.fail("Unmatched ')'");
    return node;
  }

  /**
   * Read alternatives up to the end of a group
   * @returns their node
   */
  protected choice(): Node {
    const nodes: Node[] = [this.sequence()];
    while (this.source[this.position] === "|") {
      this.position++;
      nodes.push(this.sequence());
    }
    return nodes.length === 1 ? nodes[0] : { type: "choice", nodes };
  }

  /**
   * Read what follows each other up to an alternative or the end of a group
   * @returns their node
   */
  protected sequence(): Node {
    const nodes: Node[] = [];
    while (this.position < this.source.length && !"|)".includes(this.source[this.position])) {
      const term = this.term();
      nodes.push(term.type === "start" || term.type === "end" ? term : this.quantified(term));
    }
    return nodes.length === 1 ? nodes[0] : { type: "sequence", nodes };
  }

  /**
   * Read one character, class, group or assertion
   * @returns its node
   */
  protected term(): Node {
    const char = this.source[this.position++];
    switch (char) {
      case "^":
        return { type: "start" };
      case "$":
        return { type: "end" };
      case ".":
        return { type: "set", ranges: LINE_ENDS, negated: true };
      case "(":
        return this.group();
      case "[":
        return this.characterClass();
      case "\\":
        return { type: "set", ...this.escape() };
      case "*":
      case "+":
      case "?":
      case "{":
        this.position--;
        return this.fail(`Nothing to repeat with '${char}' (write '\\${char}' for the character)`);
      default:
        return { type: "set", ranges: [[char.charCodeAt(0), char.charCodeAt(0)]], negated: false };
    }
  }

  /**
   * Read a group, after its opening parenthesis
   * @returns the node of its content
   */
  protected group(): Node {
    if (this.source[this.position] === "?") {
      const named = /^\?<[A-Za-z_$][\w$]*>/.exec(this.source.slice(this.position));
      if (this.source[this.position + 1] === ":") {
        this.position += 2;
      } else if (named) {
        this.position += named[0].length;
      } else {
        this.fail("Lookahead and lookbehind are not supported");
      }
    }
    const node = this.choice();
    if (this.source[this.position++] !== ")") {
      this.position--;
      this.fail("Missing ')'");
    }
    return node;
  }

  /**
   * Read an escape, after its backslash
   * @returns the characters it stands for
   */
  protected escape(): { ranges: Ranges; negated: boolean } {
    const char = this.source[this.position++];
    if (char === undefined) {
      this.fail("Nothing after '\\'");
    }
    if (ESCAPES[char]) {
      return ESCAPES[char];
    }
    const hexadecimal = ({ x: 2, u: 4 } as Record<string, number>)[char];
    if (hexadecimal) {
      const digits = this.source.slice(this.position, this.position + hexadecimal);
      if (!new RegExp(`^[0-9a-fA-F]{${hexadecimal}}$`).test(digits)) {
        this.fail(`'\\${char}' must be followed by ${hexadecimal} hexadecimal digits`);
      }
      this.position += hexadecimal;
      const code = parseInt(digits, 16);
      return { ranges: [[code, code]], negated: false };
    }
    if (/[A-Za-z0-9]/.test(char)) {
      this.position--;
      this.fail(`'\\${char}' is not supported (backreferences, word boundaries and Unicode properties are not)`);
    }
    return { ranges: [[char.charCodeAt(0), char.charCodeAt(0)]], negated: false };
  }

  /**
   * Read a character class, after its opening bracket
   * @returns its node
   */
  protected characterClass(): Node {
    const negated = this.source[this.position] === "^";
    if (negated) this.position++;
    const ranges: Ranges = [];
    for (;;) {
      const item = this.classItem();
      if (!item) break;
      // A range needs a single character on each side: `[\d-x]` is a digit, `-` or `x`
      const single = !item.negated && item.ranges.length === 1 && item.ranges[0][0] === item.ranges[0][1];
      if (single && this.source[this.position] === "-" && this.source[this.position + 1] !== "]") {
        this.position++;
        const end = this.classItem()!;
        const endSingle = !end.negated && end.ranges.length === 1 && end.ranges[0][0] === end.ranges[0][1];
        if (endSingle) {
          if (end.ranges[0][0] < item.ranges[0][0]) this.fail("Range out of order in a character class");
          ranges.push([item.ranges[0][0], end.ranges[0][0]]);
          continue;
        }
        ranges.push(item.ranges[0], [45, 45]);
        this.addToClass(ranges, end);
        continue;
      }
      this.addToClass(ranges, item);
    }
    return { type: "set", ranges, negated };
  }

  /**
   * Add the characters of an escape to a class
   * @param ranges - the ranges of the class
   * @param item - the characters to add
   * @param item.ranges - their ranges
   * @param item.negated - whether they are the ones outside the ranges
   */
  protected addToClass(ranges: Ranges, item: { ranges: Ranges; negated: boolean }): void {
    if (!item.negated) {
      ranges.push(...item.ranges);
      return;
    }
    // The ranges of an escape are sorted, apart from each other, and none starts at 0
    let from = 0;
    for (const [low, high] of item.ranges) {
      ranges.push([from, low - 1]);
      from = high + 1;
    }
    ranges.push([from, 0xffff]);
  }

  /**
   * Read one item of a character class
   * @returns its characters, undefined at the closing bracket
   */
  protected classItem(): { ranges: Ranges; negated: boolean } | undefined {
    const char = this.source[this.position++];
    if (char === undefined) {
      this.position--;
      this.fail("Missing ']'");
    }
    if (char === "]") return undefined;
    if (char === "\\") return this.escape();
    return { ranges: [[char.charCodeAt(0), char.charCodeAt(0)]], negated: false };
  }

  /**
   * Read the quantifier of a term, if any
   * @param node - the term
   * @returns the term, repeated or not
   */
  protected quantified(node: Node): Node {
    const char = this.source[this.position];
    let min: number;
    let max: number;
    if (char === "*" || char === "+" || char === "?") {
      this.position++;
      min = char === "+" ? 1 : 0;
      max = char === "?" ? 1 : Infinity;
    } else if (char === "{") {
      const bounds = /^\{(\d+)(?:(,)(\d*))?\}/.exec(this.source.slice(this.position));
      if (!bounds) {
        this.fail("'{' must start a repetition such as {2}, {2,} or {2,5} (write '\\{' for the character)");
      }
      this.position += bounds[0].length;
      min = Number(bounds[1]);
      max = bounds[2] ? (bounds[3] ? Number(bounds[3]) : Infinity) : min;
      if (max < min) this.fail("Repetition out of order");
    } else {
      return node;
    }
    // Lazy or not, the same values are accepted
    if (this.source[this.position] === "?") this.position++;
    if ("*+?{".includes(this.source[this.position] ?? " ")) this.fail("Nothing to repeat");
    return { type: "repeat", node, min, max };
  }
}

/**
 * A regular expression evaluated in a time proportional to the value: no value makes it slow, whatever the pattern
 *
 * `RegExp` tries the ways to match a value one after the other, and a pattern such as `(a+)+$` has a number of ways that
 * doubles with each character. This one follows all the ways at once: a test costs at most the length of the value
 * times the size of the pattern, and both are limited. So it can evaluate a pattern that was not written by the
 * developer, or one that is tested against what any caller sends.
 *
 * A pattern must match the whole value, each of its alternatives too: `a|b` accepts `a` and `b` only. It is case
 * sensitive and has no flag. The syntax is the one of `RegExp` without backreferences (`\1`), lookahead and
 * lookbehind (`(?=`, `(?<!`...), word boundaries (`\b`) and Unicode properties (`\p{L}`): a pattern with one of them is
 * refused when compiled, with an error that names it.
 */
export class SafeRegExp {
  /** Kind of each instruction */
  protected operations: number[] = [];
  /** First argument of each instruction: where to continue, or the index of its set */
  protected first: number[] = [];
  /** Second argument of each instruction: the other place to continue */
  protected second: number[] = [];
  /** Sets of characters */
  protected sets: { ranges: Ranges; negated: boolean }[] = [];
  /** Longest value tested */
  protected maxLength: number;
  /** Most instructions */
  protected maxStates: number;
  /** Instructions already followed at the current position, by the number of the position that followed them */
  protected seen: Uint32Array;
  /** Number of the current position, across the tests */
  protected generation = 0;

  /**
   * Compile a pattern
   * @param source - the pattern, with or without its own `^` and `$`
   * @param options - the limits of the pattern and of the values
   * @throws SafeRegExpError when the pattern is not valid, uses what is not supported, or is too large
   */
  constructor(
    public readonly source: string,
    options: SafeRegExpOptions = {}
  ) {
    const maxPatternLength = options.maxPatternLength ?? 1024;
    this.maxStates = options.maxStates ?? 5000;
    this.maxLength = options.maxLength ?? 2048;
    if (typeof source !== "string") {
      throw new SafeRegExpError("A pattern must be a string");
    }
    if (source.length > maxPatternLength) {
      throw new SafeRegExpError(`A pattern has at most ${maxPatternLength} characters`);
    }
    this.emit(new Parser(source).parse());
    this.add(MATCH);
    this.seen = new Uint32Array(this.operations.length);
  }

  /**
   * Compile a pattern, or tell why it cannot be
   * @param source - the pattern
   * @param options - the limits of the pattern and of the values
   * @returns the reason the pattern is refused, undefined when it is accepted
   */
  static check(source: string, options?: SafeRegExpOptions): string | undefined {
    try {
      new SafeRegExp(source, options);
    } catch (err) {
      return (err as Error).message;
    }
  }

  /**
   * Add an instruction
   * @param operation - its kind
   * @param first - its first argument
   * @param second - its second argument
   * @returns its index
   */
  protected add(operation: number, first: number = 0, second: number = 0): number {
    if (this.operations.length >= this.maxStates) {
      throw new SafeRegExpError(
        `The pattern '${this.source}' is too large: shorten its bounded repetitions ({n,m}), ` +
          `it needs more than ${this.maxStates} states`
      );
    }
    this.operations.push(operation);
    this.first.push(first);
    this.second.push(second);
    return this.operations.length - 1;
  }

  /**
   * Add the instructions of a node
   * @param node - the node
   */
  protected emit(node: Node): void {
    switch (node.type) {
      case "set":
        this.sets.push(node);
        this.add(CHAR, this.sets.length - 1);
        return;
      case "start":
        this.add(START);
        return;
      case "end":
        this.add(END);
        return;
      case "sequence":
        node.nodes.forEach(child => this.emit(child));
        return;
      case "choice": {
        const jumps: number[] = [];
        node.nodes.forEach((child, index) => {
          if (index === node.nodes.length - 1) {
            this.emit(child);
            return;
          }
          const split = this.add(SPLIT);
          this.first[split] = this.operations.length;
          this.emit(child);
          jumps.push(this.add(JUMP));
          this.second[split] = this.operations.length;
        });
        jumps.forEach(jump => (this.first[jump] = this.operations.length));
        return;
      }
      case "repeat": {
        const start = this.operations.length;
        // What reads nothing is the same once or many times
        for (let i = 0; i < node.min && (i === 0 || this.operations.length > start); i++) this.emit(node.node);
        if (node.max === Infinity) {
          const split = this.add(SPLIT);
          this.first[split] = this.operations.length;
          this.emit(node.node);
          this.add(JUMP, split);
          this.second[split] = this.operations.length;
          return;
        }
        const splits: number[] = [];
        for (let i = node.min; i < node.max; i++) {
          const split = this.add(SPLIT);
          this.first[split] = this.operations.length;
          splits.push(split);
          this.emit(node.node);
        }
        splits.forEach(split => (this.second[split] = this.operations.length));
        return;
      }
    }
  }

  /**
   * Follow an instruction up to the ones that read a character or accept the value
   * @param list - where to add them
   * @param from - the instruction
   * @param atStart - whether no character was read yet
   * @param atEnd - whether every character was read
   */
  protected follow(list: number[], from: number, atStart: boolean, atEnd: boolean): void {
    const stack = [from];
    while (stack.length) {
      const index = stack.pop()!;
      if (this.seen[index] === this.generation) continue;
      this.seen[index] = this.generation;
      switch (this.operations[index]) {
        case JUMP:
          stack.push(this.first[index]);
          break;
        case SPLIT:
          stack.push(this.second[index], this.first[index]);
          break;
        case START:
          if (atStart) stack.push(index + 1);
          break;
        case END:
          if (atEnd) stack.push(index + 1);
          break;
        default:
          list.push(index);
      }
    }
  }

  /**
   * Start a position: nothing was followed at it
   */
  protected nextGeneration(): void {
    if (++this.generation === 0xffffffff) {
      this.seen.fill(0);
      this.generation = 1;
    }
  }

  /**
   * Whether the pattern matches a whole value
   * @param value - the value
   * @returns false when it does not, when it is not a string, and when it is longer than `maxLength`
   */
  test(value: string): boolean {
    if (typeof value !== "string" || value.length > this.maxLength) {
      return false;
    }
    const length = value.length;
    let current: number[] = [];
    let next: number[] = [];
    this.nextGeneration();
    this.follow(current, 0, true, length === 0);
    for (let position = 0; position < length && current.length; position++) {
      const code = value.charCodeAt(position);
      this.nextGeneration();
      for (const index of current) {
        if (this.operations[index] !== CHAR) continue;
        const set = this.sets[this.first[index]];
        if (set.ranges.some(([low, high]) => code >= low && code <= high) !== set.negated) {
          this.follow(next, index + 1, false, position + 1 === length);
        }
      }
      current = next;
      next = [];
    }
    return current.some(index => this.operations[index] === MATCH);
  }
}
