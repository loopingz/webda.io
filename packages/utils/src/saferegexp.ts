/**
 * A pattern that {@link SafeRegExp} does not evaluate: its message says what to change
 */
export class SafeRegExpError extends Error {}

/**
 * A test that {@link SafeRegExp} gave up: the value made the pattern cost more than its `maxSteps`. Nothing is known
 * of the value, a caller that decides of an access with the test must refuse it
 */
export class SafeRegExpBudgetError extends SafeRegExpError {}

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
  /**
   * Most steps of one test: a step is one state of the pattern followed or tried at one character of the value, about
   * 3 ns each. A test that needs more throws a {@link SafeRegExpBudgetError}. Only a pattern that keeps hundreds of its
   * states in play at each character of a long value needs that many: `(a*){1000}` on 2000 `a`
   * @default 1000000
   */
  maxSteps?: number;
  /**
   * When true, the pattern may match anywhere inside the value (like `RegExp.prototype.test`) unless anchored with
   * `^` and/or `$`. When false (the default), the pattern must match the whole value.
   * @default false
   */
  partial?: boolean;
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

/** Character codes of a set held as bits, the other ones as ranges */
const BITMAP_CODES = 256;
/** Nodes read for each state a pattern may have, before it is refused: more is a pattern that repeats what reads nothing */
const NODES_PER_STATE = 16;

/**
 * Sort ranges and merge the ones that overlap or follow each other
 * @param ranges - the ranges, in any order
 * @param negated - whether the result is what the ranges leave out
 * @returns sorted ranges that are apart from each other
 */
function normalize(ranges: Ranges, negated: boolean): Ranges {
  const merged: Ranges = [];
  for (const [low, high] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && low <= last[1] + 1) {
      last[1] = Math.max(last[1], high);
    } else {
      merged.push([low, high]);
    }
  }
  if (!negated) return merged;
  const others: Ranges = [];
  let from = 0;
  for (const [low, high] of merged) {
    if (low > from) others.push([from, low - 1]);
    from = high + 1;
  }
  if (from <= 0xffff) others.push([from, 0xffff]);
  return others;
}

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
 * times the number of states of the pattern, whatever its character classes hold, and a test that would need more than
 * `maxSteps` is given up with a {@link SafeRegExpBudgetError}: with the default limits, a few milliseconds. So it can
 * evaluate a pattern that was not written by the developer, or one that is tested against what any caller sends.
 *
 * A pattern must match the whole value, each of its alternatives too: `a|b` accepts `a` and `b` only. It is case
 * sensitive and has no flag. The syntax is the one of `RegExp` without backreferences (`\1`), lookahead and
 * lookbehind (`(?=`, `(?<!`...), word boundaries (`\b`) and Unicode properties (`\p{L}`): a pattern with one of them is
 * refused when compiled, with an error that names it.
 */
export class SafeRegExp {
  /** Kind of each instruction */
  protected operations: number[] | Uint8Array = [];
  /** First argument of each instruction: where to continue, or the index of its set */
  protected first: number[] | Int32Array = [];
  /** Second argument of each instruction: the other place to continue */
  protected second: number[] | Int32Array = [];
  /** Index of the set of each node already added, and of each set by its ranges: a set is held once */
  protected known = new Map<Node | string, number>();
  /** One bit for each character code below {@link BITMAP_CODES} of each set, 8 words a set */
  protected bitmaps: number[] | Uint32Array = [];
  /** The ranges of each set from {@link BITMAP_CODES} on, sorted and apart: low, high, low, high... */
  protected ranges: Int32Array[] = [];
  /** Longest value tested */
  protected maxLength: number;
  /** Most instructions */
  protected maxStates: number;
  /** Most steps of a test */
  protected maxSteps: number;
  /** Nodes read while compiling */
  protected nodes = 0;
  /** Steps of the last test */
  protected steps = 0;
  /** Instructions already followed at the current position, by the number of the position that followed them */
  protected seen: Uint32Array;
  /** Number of the current position, across the tests */
  protected generation = 0;
  /** Instructions still to follow */
  protected stack: Int32Array;
  /** Instructions waiting for a character, at the current position and at the next one */
  protected threads: [Int32Array, Int32Array];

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
    this.maxSteps = options.maxSteps ?? 1_000_000;
    if (typeof source !== "string") {
      throw new SafeRegExpError("A pattern must be a string");
    }
    if (source.length > maxPatternLength) {
      throw new SafeRegExpError(`A pattern has at most ${maxPatternLength} characters`);
    }
    const parsed = new Parser(source).parse();
    const root: Node = options.partial
      ? {
          type: "sequence",
          nodes: [
            { type: "repeat", node: { type: "set", ranges: [], negated: true }, min: 0, max: Infinity },
            parsed,
            { type: "repeat", node: { type: "set", ranges: [], negated: true }, min: 0, max: Infinity }
          ]
        }
      : parsed;
    this.emit(root);
    this.add(MATCH);
    this.known.clear();
    this.operations = Uint8Array.from(this.operations);
    this.first = Int32Array.from(this.first);
    this.second = Int32Array.from(this.second);
    this.bitmaps = Uint32Array.from(this.bitmaps);
    const size = this.operations.length;
    this.seen = new Uint32Array(size);
    // An instruction is followed once at a position, and continues at two places at most
    this.stack = new Int32Array(2 * size + 1);
    this.threads = [new Int32Array(size), new Int32Array(size)];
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
    this.first[this.operations.length] = first;
    this.second[this.operations.length] = second;
    this.operations[this.operations.length] = operation;
    return this.operations.length - 1;
  }

  /**
   * The set of a node, held once for all the nodes with the same characters: testing a character does not depend on
   * how the class was written
   * @param node - the node
   * @param node.ranges - its ranges, as written
   * @param node.negated - whether it is the characters outside the ranges
   * @returns the index of the set
   */
  protected useSet(node: { ranges: Ranges; negated: boolean }): number {
    let index = this.known.get(node as Node);
    if (index !== undefined) return index;
    const ranges = normalize(node.ranges, node.negated);
    const key = ranges.join(";");
    index = this.known.get(key);
    if (index === undefined) {
      index = this.ranges.length;
      const bitmap = [0, 0, 0, 0, 0, 0, 0, 0];
      const above: number[] = [];
      for (const [low, high] of ranges) {
        for (let code = low; code <= high && code < BITMAP_CODES; code++) bitmap[code >>> 5] |= 1 << (code & 31);
        if (high >= BITMAP_CODES) above.push(Math.max(low, BITMAP_CODES), high);
      }
      bitmap.forEach(word => ((this.bitmaps as number[])[this.bitmaps.length] = word >>> 0));
      this.ranges.push(Int32Array.from(above));
      this.known.set(key, index);
    }
    this.known.set(node as Node, index);
    return index;
  }

  /**
   * Add the instructions of a node
   * @param node - the node
   */
  protected emit(node: Node): void {
    // A group that reads nothing adds no state: what it costs to read again and again is counted here
    if (++this.nodes > this.maxStates * NODES_PER_STATE) {
      throw new SafeRegExpError(
        `The pattern '${this.source}' is too large: it repeats groups that read nothing, remove them`
      );
    }
    switch (node.type) {
      case "set":
        this.add(CHAR, this.useSet(node));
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
   * @param count - how many it already has
   * @param from - the instruction
   * @param atStart - whether no character was read yet
   * @param atEnd - whether every character was read
   * @returns how many the list has now
   */
  protected follow(list: Int32Array, count: number, from: number, atStart: boolean, atEnd: boolean): number {
    const { operations, first, second, seen, stack, generation } = this;
    let size = 0;
    let steps = 0;
    stack[size++] = from;
    while (size) {
      const index = stack[--size];
      steps++;
      if (seen[index] === generation) continue;
      seen[index] = generation;
      switch (operations[index]) {
        case JUMP:
          stack[size++] = first[index];
          break;
        case SPLIT:
          stack[size++] = second[index];
          stack[size++] = first[index];
          break;
        case START:
          if (atStart) stack[size++] = index + 1;
          break;
        case END:
          if (atEnd) stack[size++] = index + 1;
          break;
        default:
          list[count++] = index;
      }
    }
    this.steps += steps;
    return count;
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
   * Whether a set has a character that is not in its bitmap
   * @param set - the index of the set
   * @param code - the code of the character
   * @returns true when it has it
   */
  protected hasAbove(set: number, code: number): boolean {
    const ranges = this.ranges[set];
    let low = 0;
    let high = ranges.length / 2 - 1;
    while (low <= high) {
      this.steps++;
      const middle = (low + high) >>> 1;
      if (code < ranges[middle * 2]) high = middle - 1;
      else if (code > ranges[middle * 2 + 1]) low = middle + 1;
      else return true;
    }
    return false;
  }

  /**
   * Whether the pattern matches a whole value
   * @param value - the value
   * @returns false when it does not, when it is not a string, and when it is longer than `maxLength`
   * @throws SafeRegExpBudgetError when the test needs more than `maxSteps`: the value is then to be refused
   */
  test(value: string): boolean {
    if (typeof value !== "string" || value.length > this.maxLength) {
      return false;
    }
    const length = value.length;
    const { operations, first, bitmaps } = this;
    let [current, next] = this.threads;
    this.steps = 0;
    this.nextGeneration();
    let count = this.follow(current, 0, 0, true, length === 0);
    for (let position = 0; position < length && count; position++) {
      const code = value.charCodeAt(position);
      this.nextGeneration();
      let following = 0;
      for (let thread = 0; thread < count; thread++) {
        const index = current[thread];
        if (operations[index] !== CHAR) continue;
        const set = first[index];
        if (code < BITMAP_CODES ? (bitmaps[set * 8 + (code >>> 5)] >>> (code & 31)) & 1 : this.hasAbove(set, code)) {
          following = this.follow(next, following, index + 1, false, position + 1 === length);
        }
      }
      this.steps += count;
      if (this.steps > this.maxSteps) {
        throw new SafeRegExpBudgetError(
          `The pattern '${this.source}' needs more than ${this.maxSteps} steps on a value of ${length} characters`
        );
      }
      [current, next] = [next, current];
      count = following;
    }
    for (let thread = 0; thread < count; thread++) {
      if (operations[current[thread]] === MATCH) return true;
    }
    return false;
  }
}
