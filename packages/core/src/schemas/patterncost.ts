/**
 * Number of characters a pattern can match before it is not analyzed anymore, once its short repetitions are written out
 */
const MAX_POSITIONS = 1000;

/**
 * Longest repetition that is written out: over it, `{n,m}` is read as `*`
 */
const MAX_COPIES = 10;

/**
 * Number of steps of the analysis of a loop
 */
const MAX_STEPS = 1e6;

/**
 * Characters on which two classes are compared, in addition to the ones of the pattern
 */
const SAMPLES = [...Array(128).keys(), 0xa0, 0xe9, 0x3b1, 0x2028, 0x4e2d, 0xfeff, 0x1f600];

/**
 * How long a pattern can take to refuse a text of n characters
 */
export type PatternCost = {
  /**
   * The time grows like n^degree: 1 for a linear pattern, Infinity for an exponential one
   */
  degree: number;
};

/**
 * What a part of a pattern can start and end with, as positions
 */
type Fragment = {
  /**
   * Whether it can match nothing
   */
  nullable: boolean;
  /**
   * The positions it can start with
   */
  first: number[];
  /**
   * The positions it can end with
   */
  last: number[];
};

/**
 * A pattern that was read
 */
type Automaton = {
  /**
   * The positions that can follow a position, with the number of ways to go there
   */
  follow: Map<number, number>[];
  /**
   * Whether two positions have a common character
   */
  common: (a: number, b: number) => boolean;
  /**
   * All the positions that can come after a position
   */
  next: Set<number>[];
};

/**
 * What matches nothing
 */
const EMPTY: Fragment = { nullable: true, first: [], last: [] };

/**
 * Reads a pattern as an automaton: a position for each character it matches, and the positions that can follow it
 */
class PatternReader {
  /**
   * The source of what each position matches
   */
  readonly atoms: string[] = [];
  /**
   * The positions that can follow a position, with the number of ways to go there
   */
  readonly follow: Map<number, number>[] = [];
  /**
   * Where the reader is
   */
  private index = 0;

  /**
   * Create a new PatternReader
   * @param source - the pattern, valid
   */
  constructor(private readonly source: string) {}

  /**
   * Read the whole pattern
   *
   * A text is searched from each of its characters: like a pattern that starts with `[^]*`, unless it has a `^`.
   */
  read(): void {
    const any = this.repeat(this.atom("[^]"));
    const pattern = this.alternatives();
    if (!isAnchored(this.source)) this.concat(any, pattern);
  }

  /**
   * Add a position
   * @param atom - the source of what it matches
   * @returns the fragment
   */
  private atom(atom: string): Fragment {
    if (this.atoms.length === MAX_POSITIONS) throw new Error("Too many positions");
    const position = this.atoms.push(atom) - 1;
    this.follow.push(new Map());
    return { nullable: false, first: [position], last: [position] };
  }

  /**
   * Let positions follow others
   * @param from - the first ones
   * @param to - the ones that can come next
   */
  private link(from: number[], to: number[]): void {
    for (const position of from) {
      const next = this.follow[position];
      for (const target of to) next.set(target, (next.get(target) ?? 0) + 1);
    }
  }

  /**
   * One fragment after another
   * @param left - the first one
   * @param right - the second one
   * @returns both
   */
  private concat(left: Fragment, right: Fragment): Fragment {
    this.link(left.last, right.first);
    return {
      nullable: left.nullable && right.nullable,
      first: left.nullable ? [...left.first, ...right.first] : left.first,
      last: right.nullable ? [...left.last, ...right.last] : right.last
    };
  }

  /**
   * A fragment any number of times
   * @param fragment - the fragment
   * @returns the repetition
   */
  private repeat(fragment: Fragment): Fragment {
    this.link(fragment.last, fragment.first);
    return { ...fragment, nullable: true };
  }

  /**
   * Read alternatives, up to the end of their group
   * @returns the fragment
   */
  private alternatives(): Fragment {
    let result = this.sequence();
    while (this.source[this.index] === "|") {
      this.index++;
      const other = this.sequence();
      result = {
        nullable: result.nullable || other.nullable,
        first: [...result.first, ...other.first],
        last: [...result.last, ...other.last]
      };
    }
    return result;
  }

  /**
   * Read terms, up to the end of their alternative
   * @returns the fragment
   */
  private sequence(): Fragment {
    let result = EMPTY;
    while (this.index < this.source.length && !"|)".includes(this.source[this.index])) {
      result = this.concat(result, this.quantified());
    }
    return result;
  }

  /**
   * Read a term with its quantifier
   * @returns the fragment
   */
  private quantified(): Fragment {
    const start = this.index;
    const term = this.term();
    const [quantifier, symbol, low, comma, high] = /^(?:([*+?])|\{(\d+)(,?)(\d*)\})\??/.exec(
      this.source.slice(this.index)
    ) ?? [""];
    if (!quantifier) return term;
    const end = this.index + quantifier.length;
    const min = symbol ? Number(symbol === "+") : Number(low);
    let max = symbol === "?" ? 1 : Infinity;
    if (!symbol && !(comma && !high)) max = comma ? Number(high) : min;
    let result = term;
    if (max > MAX_COPIES) {
      // Each of the copies can match nothing: as many ways as for `(a*)*`
      if (term.nullable && min > 1) this.link(term.last, term.first);
      result = this.repeat(term);
      result.nullable = min === 0 || term.nullable;
    } else {
      // A copy is only tried after the previous one: it can end with any of them, from the last required one
      const last = min <= 1 ? [...term.last] : [];
      for (let copy = 2; copy <= max; copy++) {
        this.index = start;
        result = this.concat(result, this.term());
        if (copy >= min) last.push(...result.last);
      }
      result = { nullable: min === 0 || term.nullable, first: result.first, last };
    }
    this.index = end;
    return max === 0 ? EMPTY : result;
  }

  /**
   * Read a character, a class, an assertion or a group
   * @returns the fragment
   */
  private term(): Fragment {
    const rest = this.source.slice(this.index);
    if (rest[0] === "(") {
      const [prefix, look] = /^\((?:\?(?:(<?[=!])|<[^>]*>|[a-z-]*:))?/.exec(rest);
      this.index += prefix.length;
      const group = this.alternatives();
      this.index++;
      // What an assertion reads is read again by what follows it
      return look ? { nullable: true, first: group.first, last: [] } : group;
    }
    if (/^\\(?:[1-9]|k<)/.test(rest)) {
      throw new Error("References are not followed");
    }
    const [atom] =
      /^(?:\\(?:[pP]\{[^}]*\}|u\{[^}]*\}|u[dD][89abAB]..\\u[dD][c-fC-F]..|u....|x..|c.|[^])|\[(?:\\[^]|[^\]\\])*\]|[^])/u.exec(
        rest
      );
    this.index += atom.length;
    return /^(?:[$^]|\\[bB])$/.test(atom) ? EMPTY : this.atom(atom);
  }
}

/**
 * Whether every alternative of a pattern starts with `^`
 * @param source - the pattern
 * @returns true when it can only match from the start of the text
 */
function isAnchored(source: string): boolean {
  let depth = 0;
  let anchored = source.startsWith("^");
  for (const [token] of source.matchAll(/\\[^]|\[(?:\\[^]|[^\]\\])*\]|[^]/g)) {
    if (token === "(") depth++;
    else if (token === ")") depth--;
    else if (token === "|" && depth === 0) anchored = false;
  }
  // `^a|^b` is rare, and only taken for slower than it is
  return anchored;
}

/**
 * The pairs of positions that have a common character
 * @param atoms - the source of what each position matches
 * @param flags - the flags of the pattern
 * @returns whether two positions do
 */
function overlaps(atoms: string[], flags: string): (a: number, b: number) => boolean {
  const codes = new Set(SAMPLES);
  for (const atom of atoms) {
    for (const [text, hex] of atom.matchAll(/\\(?:u\{?|x)([0-9a-fA-F]+)\}?|[^]/gu)) {
      const code = hex ? parseInt(hex, 16) : text.codePointAt(0);
      for (const near of [code - 1, code, code + 1]) {
        if (near >= 0 && near <= 0x10ffff) codes.add(near);
      }
    }
  }
  const characters = [...codes].map(code => String.fromCodePoint(code));
  const matched = new Map<string, Set<string>>();
  for (const atom of atoms) {
    if (matched.has(atom)) continue;
    const regexp = new RegExp(`^(?:${atom})$`, flags);
    matched.set(atom, new Set(characters.filter(character => regexp.test(character))));
  }
  return (a, b) => {
    const others = matched.get(atoms[b]);
    for (const character of matched.get(atoms[a])) {
      if (others.has(character)) return true;
    }
    return false;
  };
}

/**
 * The positions reached from another one
 * @param follow - the positions that can follow each one
 * @param from - the position
 * @returns the positions, without the first one when nothing comes back to it
 */
function reached(follow: Map<number, number>[], from: number): Set<number> {
  const result = new Set<number>();
  const pending = [from];
  while (pending.length > 0) {
    for (const next of follow[pending.pop()].keys()) {
      if (!result.has(next)) {
        result.add(next);
        pending.push(next);
      }
    }
  }
  return result;
}

/**
 * Whether two loops can share the characters of a text: each place to go from the first one to the second one is tried
 * @param automaton - the pattern
 * @param first - the positions of the first loop
 * @param second - the positions of the second loop
 * @returns true when a text can stay in the first loop, stay in the second one, or go from one to the other; true as well
 * when there are too many positions to know
 */
function canShare(automaton: Automaton, first: Set<number>, second: Set<number>): boolean {
  const { follow, common, next } = automaton;
  let steps = MAX_STEPS;
  for (const from of first) {
    for (const to of second) {
      if (!common(from, to)) continue;
      // Three readings of the same text: they start at (from, from, to) and end at (from, to, to)
      const seen = new Set<string>();
      const pending = [[from, from, to]];
      while (pending.length > 0) {
        const [stay, move, end] = pending.pop();
        for (const a of follow[stay].keys()) {
          if (!first.has(a)) continue;
          for (const b of follow[move].keys()) {
            if (!(b === to || next[b].has(to)) || !common(a, b)) continue;
            for (const c of follow[end].keys()) {
              if (--steps < 0) return true;
              if (!second.has(c) || !common(a, c) || !common(b, c)) continue;
              if (a === from && b === to && c === to) return true;
              const state = `${a},${b},${c}`;
              if (!seen.has(state)) {
                seen.add(state);
                pending.push([a, b, c]);
              }
            }
          }
        }
      }
    }
  }
  return false;
}

/**
 * Whether a loop can read the same text in two ways: each time it does, the time doubles
 * @param automaton - the pattern
 * @param loop - the positions of the loop
 * @returns true when it can, or when there are too many positions to know
 */
function isAmbiguous(automaton: Automaton, loop: Set<number>): boolean {
  const { follow, common } = automaton;
  let steps = MAX_STEPS;
  // The pairs of positions two readings of the same text can be at once they left each other
  const apart = new Set<number>();
  const pending = [...loop].map(position => [position, position]);
  while (pending.length > 0) {
    const [a, b] = pending.pop();
    for (const [c, ways] of follow[a]) {
      if (!loop.has(c)) continue;
      if (a === b && ways > 1) return true;
      for (const d of follow[b].keys()) {
        if (--steps < 0) return true;
        if (!loop.has(d) || !common(c, d)) continue;
        if (c === d) {
          // They meet again: the loop goes back to where they left
          if (a !== b) return true;
        } else if (!apart.has(c * MAX_POSITIONS + d)) {
          apart.add(c * MAX_POSITIONS + d);
          pending.push([c, d]);
        }
      }
    }
  }
  return false;
}

/**
 * Tell how long a pattern can take to refuse a text, by the number of ways it can read it
 *
 * It can be taken for slower than it is, for what it does not follow exactly: assertions, long repetitions, references
 * to a group.
 * @param source - the pattern, valid
 * @param flags - its flags
 * @returns its cost
 */
export function measurePattern(source: string, flags: string = "u"): PatternCost {
  const reader = new PatternReader(source);
  try {
    reader.read();
  } catch {
    // Not analyzed: it can be an exponential one
    return { degree: Infinity };
  }
  const { atoms, follow } = reader;
  const common = overlaps(atoms, flags.replace(/[gy]/g, ""));
  const next = atoms.map((_, position) => reached(follow, position));
  const automaton: Automaton = { follow, common, next };
  const loops: { positions: Set<number>; degree: number }[] = [];
  for (const [position, reachable] of next.entries()) {
    if (!reachable.has(position) || loops.some(({ positions }) => positions.has(position))) continue;
    const positions = new Set([...reachable].filter(other => next[other].has(position)));
    if (isAmbiguous(automaton, positions)) return { degree: Infinity };
    loops.push({ positions, degree: 0 });
  }
  /**
   * The most loops, from this one, that can share the characters of a text in several ways
   * @param loop - the loop
   * @returns their number
   */
  const chain = (loop: (typeof loops)[number]): number => {
    if (loop.degree === 0) {
      const [start] = loop.positions;
      loop.degree = 1;
      for (const other of loops) {
        if (other === loop || !next[start].has([...other.positions][0])) continue;
        if (canShare(automaton, loop.positions, other.positions)) {
          loop.degree = Math.max(loop.degree, 1 + chain(other));
        }
      }
    }
    return loop.degree;
  };
  return { degree: Math.max(1, ...loops.map(chain)) };
}
