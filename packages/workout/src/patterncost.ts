/** Characters tried on every pattern, next to those its source holds */
const COMMON_CHARACTERS = "aA0 _-.";

/** How many different characters of a pattern are tried */
const MAX_CHARACTERS = 24;

/** How many parts of a pattern are tried */
const MAX_PARTS = 48;

/** Ends of the hostile strings: the second one makes most patterns fail after the repetition */
const ENDINGS = ["", "\u0001"];

/**
 * Length of the first unit of a regular expression: a character, a class or a group
 * @param source - the regular expression source
 * @param start - where the unit starts
 * @returns the index after it, without its quantifier
 */
function endOfUnit(source: string, start: number): number {
  let depth = 0;
  let inClass = false;
  let end = start;
  do {
    const char = source[end++];
    if (char === "\\") {
      end++;
    } else if (inClass) {
      inClass = char !== "]";
    } else if (char === "[") {
      inClass = true;
    } else if (char === "(") {
      depth++;
    } else if (char === ")") {
      depth--;
    }
  } while ((depth > 0 || inClass) && end < source.length);
  return end;
}

/**
 * Get what follows each unit of a pattern, groups included: a slow repetition is then reached without the text that
 * comes before it
 * @param source - the regular expression source
 * @returns the pattern and its parts
 */
function getParts(source: string): string[] {
  const parts = new Set([source]);
  const pending = [source];
  while (pending.length && parts.size < MAX_PARTS) {
    const current = pending.shift()!;
    for (let i = 0; i < current.length && parts.size < MAX_PARTS;) {
      const end = endOfUnit(current, i);
      if (current[i] === "(") {
        const inner = current.substring(i + 1, end - 1).replace(/^\?(?:<?[=!]|:|<\w+>)/, "");
        if (!parts.has(inner)) {
          parts.add(inner);
          pending.push(inner);
        }
      }
      if (i > 0) {
        parts.add(current.substring(i));
      }
      i = end;
    }
  }
  return [...parts];
}

/**
 * Get the texts whose repetition is hostile to a pattern
 * @param source - the regular expression source
 * @returns the characters and words it is about
 */
function getRepeatedTexts(source: string): string[] {
  const texts = new Set([...new Set(COMMON_CHARACTERS + source)].slice(0, MAX_CHARACTERS));
  const words = (source.match(/[A-Za-z0-9]{2,16}/g) ?? []).slice(0, 8);
  for (const word of words) {
    texts.add(word);
  }
  return [...texts];
}

/**
 * Measure a pattern on hostile strings of growing length, up to the length it will run on
 *
 * The length grows slowly so that a pattern whose time explodes is stopped soon after the budget. It is a measure, not a
 * proof: a pattern can be slow on a text that is not tried here.
 *
 * @param source - the regular expression source
 * @param flags - its flags
 * @param maxLength - length of the longest string it will run on
 * @param budget - milliseconds one run can take
 * @param now - clock, in milliseconds
 * @param cpu - clock of the processor time of this thread, in milliseconds, which does not count what other programs take
 * @returns true if a run took longer than the budget
 */
export function isSlowPattern(
  source: string,
  flags: string,
  maxLength: number,
  budget: number,
  now: () => number = () => performance.now(),
  cpu: () => number = () => {
    const { user, system } = process.threadCpuUsage();
    return (user + system) / 1000;
  }
): boolean {
  /**
   * Time one run
   * @param regexp - the pattern
   * @param text - the hostile string
   * @param clock - the clock to read
   * @returns milliseconds
   */
  const measure = (regexp: RegExp, text: string, clock: () => number) => {
    const start = clock();
    text.replace(regexp, "");
    return clock() - start;
  };
  const texts = getRepeatedTexts(source);
  for (const part of getParts(source)) {
    let regexp: RegExp;
    try {
      regexp = new RegExp(part, flags);
    } catch {
      // A part that means nothing alone, such as a reference to a group
      continue;
    }
    for (const text of texts) {
      for (const ending of ENDINGS) {
        for (let length = 4; length <= maxLength; length = length < 32 ? length + 1 : Math.ceil(length * 1.1)) {
          const hostile = text.repeat(Math.ceil(length / text.length)) + ending;
          // The processor time is slower to read: only when the time that passed is too long
          if (measure(regexp, hostile, now) > budget && measure(regexp, hostile, cpu) > budget) {
            return true;
          }
        }
      }
    }
  }
  return false;
}
