/**
 * A custom pattern, as an object
 */
export interface RedactionPatternDefinition {
  /** Regular expression source */
  pattern: string;
  /** Flags of the regular expression (`g` is always added) */
  flags?: string;
  /** Text written instead of a match (default: `[REDACTED:<name>]`) */
  replacement?: string;
}

/**
 * Options of the redaction filter
 */
export interface RedactionOptions {
  /**
   * Set to false to turn the filter off
   *
   * @default true
   */
  enabled?: boolean;
  /**
   * Additional sensitive keys: the value of such a key is never printed
   *
   * Compared without case and without `-`, `_`, `.`, `:` and spaces
   */
  keys?: string[];
  /**
   * Keys that are never considered sensitive, to turn a built-in key off
   */
  allowKeys?: string[];
  /**
   * Patterns searched in strings
   *
   * `false` turns a built-in pattern off, `true` turns an opt-in one on, a string or an object adds a custom one
   */
  patterns?: { [name: string]: boolean | string | RedactionPatternDefinition };
  /**
   * Keep the last four digits of a payment card number
   *
   * @default false
   */
  keepCardLast4?: boolean;
  /**
   * Depth after which an object is summarised
   *
   * @default 10
   */
  maxDepth?: number;
  /**
   * Number of keys or items read in one object, the others are summarised
   *
   * @default 1000
   */
  maxKeys?: number;
  /**
   * Number of values read in one record, the others are summarised
   *
   * @default 10000
   */
  maxNodes?: number;
  /**
   * Length after which a string is cut
   *
   * @default 16384
   */
  maxStringLength?: number;
  /**
   * Custom patterns are run on pieces of a string of that length at most
   *
   * @default 4096
   */
  customPatternMaxLength?: number;
}

/**
 * A pattern searched in strings
 */
interface StringPattern {
  /** Name used in the configuration */
  name: string;
  /** Global regular expression, linear on any input */
  regexp: RegExp;
  /** Characters a string must hold for the pattern to match, as bits */
  flags?: number;
  /** Number of digits a string must hold for the pattern to match */
  digits?: number;
  /** A string must hold one of these for the pattern to match */
  needles?: string[];
  /** Replacement of a match: returning the match keeps it */
  replace: (match: string, ...groups: any[]) => string;
}

/** Kind of a sensitive key */
type KeyKind = "secret" | "card" | "ssn";

/** Keys that are sensitive when they are the whole name */
const EXACT_KEYS: { [key: string]: KeyKind } = {};
for (const key of "pass pwd auth jwt bearer otp pin sid session sig signature apikey xapikey".split(" ")) {
  EXACT_KEYS[key] = "secret";
}
for (const key of "card pan cvv cvc cvv2 cvc2 ccnumber ccnum cardno".split(" ")) {
  EXACT_KEYS[key] = "card";
}
EXACT_KEYS["ssn"] = "ssn";

/** Keys that are sensitive when the name contains them */
const CONTAINED_KEYS: [string, KeyKind][] = [
  ["password", "secret"],
  ["passwd", "secret"],
  ["passphrase", "secret"],
  ["secret", "secret"],
  ["token", "secret"],
  ["authorization", "secret"],
  ["cookie", "secret"],
  ["apikey", "secret"],
  ["privatekey", "secret"],
  ["credential", "secret"],
  ["sessionid", "secret"],
  ["signature", "secret"],
  ["creditcard", "card"],
  ["cardnumber", "card"],
  ["socialsecurity", "ssn"]
];

/** Patterns that are off unless asked for */
const OPT_IN = ["ssnBare", "entropy", "iban", "email", "phone"];

/** Characters whose presence is needed by a pattern, as bits */
const DASH = 1,
  DOT = 2,
  AT = 4,
  COLON = 8,
  EQUAL = 16,
  QUOTE = 32,
  UNDERSCORE = 64,
  SPACE = 128,
  LETTER_B = 256,
  LETTER_A = 512;
const CHAR_FLAGS = new Uint16Array(128);
CHAR_FLAGS[66] = CHAR_FLAGS[98] = LETTER_B;
CHAR_FLAGS[65] = LETTER_A;
CHAR_FLAGS[45] = DASH;
CHAR_FLAGS[46] = DOT;
CHAR_FLAGS[64] = AT;
CHAR_FLAGS[58] = COLON;
CHAR_FLAGS[61] = EQUAL;
CHAR_FLAGS[34] = CHAR_FLAGS[39] = QUOTE;
CHAR_FLAGS[95] = UNDERSCORE;
CHAR_FLAGS[32] = SPACE;

/** Control characters that change what a terminal or a log reader shows */
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;
/** The same, new lines included */
const CONTROLS_AND_LF = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/g;

/** One test for a string that needs none of this */
const HAS_CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * Tell if a string holds a control character, line feed included
 * @param value - the string
 * @returns true if it does
 */
export function hasControlCharacters(value: string): boolean {
  return HAS_CONTROL.test(value);
}

/**
 * Write a control character as its escape sequence
 * @param char - the character
 * @returns the visible form
 */
function visibleControl(char: string): string {
  if (char === "\n") {
    return "\\n";
  } else if (char === "\r") {
    return "\\r";
  }
  const code = char.charCodeAt(0);
  return code > 0xff ? `\\u${code.toString(16)}` : `\\x${code.toString(16).padStart(2, "0")}`;
}

/**
 * Make the control characters of a string visible, so that a logged value cannot move the cursor, change colors or
 * start a new line
 *
 * Tabulations are kept.
 *
 * @param value - the string
 * @param keepNewLines - keep line feeds as they are
 * @returns the string with `\r`, `\x1b`... written out
 */
export function escapeControlCharacters(value: string, keepNewLines: boolean = false): string {
  const regexp = keepNewLines ? CONTROLS : CONTROLS_AND_LF;
  regexp.lastIndex = 0;
  if (!regexp.test(value)) {
    return value;
  }
  return value.replace(regexp, visibleControl);
}

/**
 * Check a number with the Luhn algorithm
 * @param digits - the digits only
 * @returns true if the check digit is the right one
 */
export function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * Check that digits are a number the US social security administration can issue
 * @param area - first three digits
 * @param group - next two digits
 * @param serial - last four digits
 * @returns true if it can be one
 */
function isSsn(area: string, group: string, serial: string): boolean {
  return area !== "000" && area !== "666" && area[0] !== "9" && group !== "00" && serial !== "0000";
}

/**
 * Check an IBAN with its mod 97 key
 * @param iban - the IBAN, spaces included
 * @returns true if the key is right
 */
function isIban(iban: string): boolean {
  const compact = iban.replace(/ /g, "");
  if (compact.length < 15 || compact.length > 34) {
    return false;
  }
  const moved = compact.substring(4) + compact.substring(0, 4);
  let rest = 0;
  for (let i = 0; i < moved.length; i++) {
    const code = moved.charCodeAt(i);
    const value = code >= 65 ? code - 55 : code - 48;
    rest = (value > 9 ? rest * 100 + value : rest * 10 + value) % 97;
  }
  return rest === 1;
}

/**
 * Shannon entropy of a string
 * @param value - the string
 * @returns bits per character
 */
function entropy(value: string): number {
  const counts: { [char: string]: number } = {};
  for (const char of value) {
    counts[char] = (counts[char] || 0) + 1;
  }
  let result = 0;
  for (const char in counts) {
    const p = counts[char] / value.length;
    result -= p * Math.log2(p);
  }
  return result;
}

/**
 * Refuse a regular expression whose running time can explode: a repeated group that holds an unbounded repetition
 * @param source - the regular expression source
 * @returns true if it should not be run on untrusted input
 */
export function isUnsafePattern(source: string): boolean {
  const unbounded: boolean[] = [false];
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") {
      i++;
    } else if (inClass) {
      inClass = char !== "]";
    } else if (char === "[") {
      inClass = true;
    } else if (char === "(") {
      unbounded.push(false);
    } else if (char === ")") {
      const inner = unbounded.length > 1 ? unbounded.pop() : false;
      const repeated = /^(?:[*+]|\{\d+,\})/.test(source.substring(i + 1));
      if (inner && repeated) {
        return true;
      }
      unbounded[unbounded.length - 1] ||= inner || repeated;
    } else if (char === "*" || char === "+" || (char === "{" && /^\{\d+,\}/.test(source.substring(i)))) {
      unbounded[unbounded.length - 1] = true;
    }
  }
  return false;
}

/**
 * State of the filtering of one record
 */
interface WalkState {
  /** Values read so far */
  nodes: number;
  /** Objects being read, to stop on a circular reference */
  ancestors: object[];
  /** Objects already read, with what replaces them */
  done?: Map<object, any>;
}

/** Constructors of the copies of instances, by prototype of the instance */
const NAMED_COPIES = new WeakMap<object, new () => any>();

/**
 * Get an object that prints with the class name of another one, without its methods
 * @param value - the instance to copy
 * @returns an empty object
 */
function emptyNamedCopy(value: object): any {
  const proto = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) {
    return proto === null ? Object.create(null) : {};
  }
  let copy = NAMED_COPIES.get(proto);
  if (!copy) {
    let name = "Object";
    try {
      name = String(proto.constructor.name);
    } catch {
      // A class without a readable name prints as an object
    }
    /** Stands for the class of the copies: `util.inspect` reads its name */
    copy = function NamedCopy() {} as unknown as new () => any;
    Object.defineProperty(copy, "name", { value: name });
    copy.prototype = Object.create(null, { constructor: { value: copy, enumerable: false } });
    NAMED_COPIES.set(proto, copy);
  }
  return new copy();
}

/**
 * Filter that removes credentials and personal data from what is logged
 *
 * It is a safety net: it finds well-known keys and well-known formats, it does not understand the data.
 */
export class Redactor {
  /** Whether the filter does anything */
  readonly enabled: boolean;
  /** Options with their defaults */
  protected options: Required<Omit<RedactionOptions, "keys" | "allowKeys" | "patterns" | "enabled">>;
  /** Sensitive keys added by configuration, normalised */
  protected extraKeys: Set<string>;
  /** Keys that are never sensitive, normalised */
  protected allowKeys: Set<string>;
  /** Kind of each key seen so far */
  protected keyCache = new Map<string, KeyKind | undefined>();
  /** Built-in patterns in use */
  protected patterns: StringPattern[];
  /** Custom patterns */
  protected customPatterns: StringPattern[];

  /**
   * Create a filter
   * @param options - its options
   * @throws Error if a custom pattern is not a regular expression or cannot run in bounded time
   */
  constructor(options: RedactionOptions = {}) {
    this.enabled = options.enabled !== false;
    this.options = {
      keepCardLast4: options.keepCardLast4 ?? false,
      maxDepth: options.maxDepth ?? 10,
      maxKeys: options.maxKeys ?? 1000,
      maxNodes: options.maxNodes ?? 10000,
      maxStringLength: options.maxStringLength ?? 16384,
      customPatternMaxLength: options.customPatternMaxLength ?? 4096
    };
    this.extraKeys = new Set((options.keys ?? []).map(k => Redactor.normalizeKey(k)));
    this.allowKeys = new Set((options.allowKeys ?? []).map(k => Redactor.normalizeKey(k)));
    const configured = options.patterns ?? {};
    this.patterns = this.getBuiltInPatterns()
      .filter(p => {
        const setting = configured[p.name];
        return OPT_IN.includes(p.name) ? setting === true : setting !== false;
      })
      .map(p => ({ ...p, flags: p.flags ?? 0, digits: p.digits ?? 0 }));
    this.customPatterns = [];
    for (const name in configured) {
      const setting = configured[name];
      if (typeof setting === "boolean") {
        continue;
      }
      const definition = typeof setting === "string" ? { pattern: setting } : setting;
      if (isUnsafePattern(definition.pattern)) {
        throw new Error(`Redaction pattern '${name}' repeats a group that has an unbounded repetition`);
      }
      const replacement = definition.replacement ?? `[REDACTED:${name}]`;
      this.customPatterns.push({
        name,
        regexp: new RegExp(definition.pattern, [...new Set((definition.flags ?? "") + "g")].join("")),
        replace: () => replacement
      });
    }
  }

  /**
   * Normalise a key: no case, no separator
   * @param key - the key
   * @returns the key as it is compared
   */
  static normalizeKey(key: string): string {
    return key.toLowerCase().replace(/[-_ .:]/g, "");
  }

  /**
   * Tell if the value of a key must not be printed
   * @param key - the key of an object, the name of a header or of a parameter
   * @returns the kind of data it holds, undefined if it is not sensitive
   */
  getKeyKind(key: string): KeyKind | undefined {
    if (this.keyCache.has(key)) {
      return this.keyCache.get(key);
    }
    let kind: KeyKind | undefined;
    if (key.length <= 64) {
      const normalized = Redactor.normalizeKey(key);
      if (!this.allowKeys.has(normalized)) {
        kind = EXACT_KEYS[normalized] ?? (this.extraKeys.has(normalized) ? "secret" : undefined);
        kind ??= CONTAINED_KEYS.find(([part]) => normalized.includes(part))?.[1];
      }
    }
    if (this.keyCache.size >= 5000) {
      this.keyCache.clear();
    }
    this.keyCache.set(key, kind);
    return kind;
  }

  /**
   * Tell if a sensitive key is one by its whole name: a number under such a key is hidden, when a count under a key
   * that only contains `token` is not
   * @param key - the key
   * @returns true if the whole name is a sensitive one
   */
  protected isWholeKey(key: string): boolean {
    const normalized = Redactor.normalizeKey(key);
    return EXACT_KEYS[normalized] !== undefined || this.extraKeys.has(normalized);
  }

  /**
   * Replace a payment card number
   * @param match - the number as written
   * @returns the marker, or the number if it is not a card number
   */
  protected replaceCard(match: string): string {
    const digits = match.replace(/[ -]/g, "");
    // Card numbers start with 2 to 6: this leaves timestamps and most counters alone
    if (digits[0] < "2" || digits[0] > "6" || !luhn(digits)) {
      return match;
    }
    return this.options.keepCardLast4 ? `[REDACTED:card:${digits.slice(-4)}]` : "[REDACTED:card]";
  }

  /**
   * Replace the value of a `key=value` or `key: "value"` pair when the key is sensitive
   * @param match - the pair
   * @param key - its key
   * @param valueStart - where the value starts in the pair
   * @param quote - the quote around the value
   * @returns the pair with its value replaced, or the pair
   */
  protected replacePair(match: string, key: string, valueStart: number, quote: string = ""): string {
    const kind = this.getKeyKind(key);
    if (!kind) {
      return match;
    }
    return `${match.substring(0, valueStart)}[REDACTED:${kind}]${quote}`;
  }

  /**
   * Built-in patterns
   *
   * Each of them starts where a run of its own characters starts, so that a long input is read once
   * @returns the patterns, in the order they are applied
   */
  protected getBuiltInPatterns(): StringPattern[] {
    /**
     * Replace a token
     * @param kind - the kind written in the marker
     * @returns the replacement function
     */
    const marker = (kind: string) => () => `[REDACTED:${kind}]`;
    return [
      {
        name: "privateKey",
        regexp: /-----BEGIN ([A-Z0-9 ]{0,40})PRIVATE KEY-----[\s\S]*?(?:-----END \1PRIVATE KEY-----|$)/g,
        flags: DASH,
        needles: ["PRIVATE KEY-----"],
        replace: marker("private-key")
      },
      {
        name: "jwt",
        regexp: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
        flags: DOT,
        needles: ["eyJ"],
        replace: marker("jwt")
      },
      {
        name: "authorization",
        regexp: /\b(Bearer|Basic)(\s{1,8})([A-Za-z0-9._~+/=-]{8,})/gi,
        flags: SPACE | LETTER_B,
        // A word in lowercase is the rest of a sentence, not a credential
        replace: (match, scheme, space, value) =>
          /^[a-z]+$/.test(value) ? match : `${scheme}${space}[REDACTED:credential]`
      },
      {
        name: "urlCredentials",
        regexp: /\b([a-z][a-z0-9+.-]{1,30}:\/\/[^\s:@/?#]{0,256}:)[^\s@/?#]{1,512}@/gi,
        flags: AT | COLON,
        needles: ["://"],
        replace: (_match, prefix) => `${prefix}[REDACTED:credential]@`
      },
      {
        name: "keyValue",
        regexp: /(?<![\w.%\-\]])([\w.\-[\]%]{1,64})=([^&#\s"'<>,;]+)/g,
        flags: EQUAL,
        replace: (match, key) => this.replacePair(match, key, key.length + 1)
      },
      {
        name: "keyValue",
        regexp: /(?<![\w.-])["']?([\w.-]{1,64})["']?\s{0,4}:\s{0,4}(["'])(?:(?!\2)[^\\]|\\[\s\S])*\2/g,
        flags: COLON | QUOTE,
        replace: (match, key, quote) =>
          this.replacePair(match, key, match.indexOf(quote, match.indexOf(":")) + 1, quote)
      },
      {
        name: "aws",
        regexp: /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g,
        flags: LETTER_A,
        needles: ["AKIA", "ASIA"],
        replace: marker("aws-key")
      },
      {
        name: "github",
        regexp: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})/g,
        flags: UNDERSCORE,
        needles: ["gh"],
        replace: marker("github-token")
      },
      {
        name: "slack",
        regexp: /(?<![A-Za-z0-9-])xox[abeprs]-[A-Za-z0-9-]{10,255}/g,
        flags: DASH,
        needles: ["xox"],
        replace: marker("slack-token")
      },
      {
        name: "stripe",
        regexp: /(?<![A-Za-z0-9_])[sr]k_live_[A-Za-z0-9]{16,255}/g,
        flags: UNDERSCORE,
        needles: ["k_live_"],
        replace: marker("stripe-key")
      },
      {
        name: "google",
        regexp: /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
        flags: LETTER_A,
        needles: ["AIza"],
        replace: marker("google-key")
      },
      {
        name: "card",
        regexp: /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g,
        digits: 13,
        replace: match => this.replaceCard(match)
      },
      {
        name: "ssn",
        regexp: /(?<![\d-])(\d{3})([- ])(\d{2})\2(\d{4})(?![\d-])/g,
        digits: 9,
        replace: (match, area, _sep, group, serial) => (isSsn(area, group, serial) ? "[REDACTED:ssn]" : match)
      },
      {
        name: "ssnBare",
        regexp: /(?<!\d)(\d{3})(\d{2})(\d{4})(?!\d)/g,
        digits: 9,
        replace: (match, area, group, serial) => (isSsn(area, group, serial) ? "[REDACTED:ssn]" : match)
      },
      {
        name: "iban",
        regexp: /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?(?![A-Za-z0-9])/g,
        digits: 2,
        replace: match => (isIban(match) ? "[REDACTED:iban]" : match)
      },
      {
        name: "email",
        regexp: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}/g,
        flags: AT | DOT,
        replace: marker("email")
      },
      {
        name: "phone",
        regexp: /(?<![\w+])\+[1-9](?:[ .-]?\d){7,14}(?!\d)|(?<![\w(])\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?!\d)/g,
        digits: 8,
        replace: marker("phone")
      },
      {
        name: "entropy",
        regexp: /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_=-]{32,}/g,
        replace: match =>
          /\d/.test(match) && /[A-Za-z]/.test(match) && entropy(match) >= 3.5 ? "[REDACTED:token]" : match
      }
    ];
  }

  /**
   * Filter a string
   * @param value - the string
   * @returns the string without what the patterns found
   */
  redactString(value: string): string {
    if (!this.enabled || value.length < 9) {
      return value;
    }
    let result = value;
    let cut = 0;
    if (result.length > this.options.maxStringLength) {
      cut = result.length - this.options.maxStringLength;
      result = result.substring(0, this.options.maxStringLength);
    }
    let flags = 0;
    let digits = 0;
    for (let i = 0; i < result.length; i++) {
      const code = result.charCodeAt(i);
      if (code >= 48 && code <= 57) {
        digits++;
      } else if (code < 128) {
        flags |= CHAR_FLAGS[code];
      }
    }
    const patterns = this.patterns;
    for (let p = 0; p < patterns.length; p++) {
      const pattern = patterns[p];
      if ((flags & pattern.flags!) !== pattern.flags || digits < pattern.digits!) {
        continue;
      }
      let found = pattern.needles === undefined;
      for (let i = 0; !found && i < pattern.needles!.length; i++) {
        found = result.includes(pattern.needles![i]);
      }
      if (found) {
        result = result.replace(pattern.regexp, pattern.replace);
      }
    }
    if (this.customPatterns.length) {
      result = this.applyCustomPatterns(result);
    }
    return cut ? `${result}… [${cut} more characters]` : result;
  }

  /**
   * Run the custom patterns, on pieces of bounded length
   * @param value - the string
   * @returns the string without what they found
   */
  protected applyCustomPatterns(value: string): string {
    const size = this.options.customPatternMaxLength;
    let result = "";
    for (let i = 0; i < value.length; i += size) {
      let piece = value.substring(i, i + size);
      for (const pattern of this.customPatterns) {
        piece = piece.replace(pattern.regexp, pattern.replace);
      }
      result += piece;
    }
    return result;
  }

  /**
   * Filter the arguments of a log record
   *
   * A value that holds nothing sensitive is returned as is, another one is copied: the caller's objects are never
   * modified. It never throws.
   *
   * @param args - the arguments
   * @returns the arguments to give to the loggers
   */
  redactArgs(args: any[]): any[] {
    if (!this.enabled) {
      return args;
    }
    try {
      const state: WalkState = { nodes: 0, ancestors: [] };
      let result = args;
      for (let i = 0; i < args.length; i++) {
        const safe = this.walk(args[i], 0, state);
        if (safe !== args[i]) {
          if (result === args) {
            result = args.slice();
          }
          result[i] = safe;
        }
      }
      return result;
    } catch {
      return ["[REDACTED:error] this record could not be filtered"];
    }
  }

  /**
   * Filter one value
   *
   * @param value - the value
   * @returns the value to print, the same one if it holds nothing sensitive
   */
  redact<T>(value: T): T {
    return this.redactArgs([value])[0];
  }

  /**
   * Filter the value of a key
   * @param key - the key
   * @param value - its value
   * @param depth - depth of the object that holds it
   * @param state - state of the record
   * @returns the value to print
   */
  protected walkEntry(key: unknown, value: any, depth: number, state: WalkState): any {
    if (typeof key === "string") {
      const kind = this.getKeyKind(key);
      if (kind) {
        const type = typeof value;
        if (
          (type === "string" && value !== "") ||
          (type === "object" && value !== null) ||
          type === "bigint" ||
          (type === "number" && this.isWholeKey(key))
        ) {
          return `[REDACTED:${kind}]`;
        }
      }
    }
    return this.walk(value, depth + 1, state);
  }

  /**
   * Filter a value of any type
   * @param value - the value
   * @param depth - its depth in the record
   * @param state - state of the record
   * @returns the value to print
   */
  protected walk(value: any, depth: number, state: WalkState): any {
    const type = typeof value;
    if (type === "string") {
      return this.redactString(value);
    } else if (type === "number" || type === "bigint") {
      if (value >= 1e12 && (type === "bigint" || Number.isInteger(value))) {
        const digits = value.toString();
        return digits.length <= 19 && this.replaceCard(digits) !== digits ? this.replaceCard(digits) : value;
      }
      return value;
    } else if (type !== "object" || value === null) {
      return value;
    }
    const known = state.done?.get(value);
    if (known !== undefined) {
      return known;
    }
    if (state.ancestors.includes(value)) {
      return "[Circular]";
    }
    if (++state.nodes > this.options.maxNodes) {
      return "[Truncated: record too large]";
    }
    if (depth > this.options.maxDepth) {
      return "[Truncated: too deep]";
    }
    state.ancestors.push(value);
    let result: any;
    try {
      result = this.walkObject(value, depth, state);
    } catch {
      result = "[REDACTED:error]";
    }
    state.ancestors.pop();
    (state.done ??= new Map()).set(value, result);
    return result;
  }

  /**
   * Filter an object
   * @param value - the object
   * @param depth - its depth in the record
   * @param state - state of the record
   * @returns the object to print
   */
  protected walkObject(value: any, depth: number, state: WalkState): any {
    if (Array.isArray(value)) {
      return this.walkArray(value, depth, state);
    } else if (value instanceof Error) {
      return this.walkError(value, depth, state);
    } else if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
      return `[${value.constructor.name}: ${value.byteLength} bytes]`;
    } else if (value instanceof Map) {
      return this.walkMap(value, depth, state);
    } else if (value instanceof Set) {
      const items = [...value];
      const safe = this.walkArray(items, depth, state);
      return safe === items ? value : new Set(safe);
    } else if (value instanceof URL || value instanceof URLSearchParams) {
      return this.redactString(value.toString());
    } else if (
      value instanceof Date ||
      value instanceof RegExp ||
      value instanceof Promise ||
      ArrayBuffer.isView(value)
    ) {
      return value;
    } else if (typeof Headers !== "undefined" && value instanceof Headers) {
      return this.walk(Object.fromEntries(value.entries()), depth, state);
    }
    let source = value;
    let converted = false;
    if (typeof value.toJSON === "function") {
      // What a structured logger prints: read once here, the loggers get the result
      source = value.toJSON();
      converted = true;
      if (typeof source !== "object" || source === null || Array.isArray(source)) {
        return this.walk(source, depth, state);
      }
    }
    return this.walkProperties(value, source, converted, depth, state);
  }

  /**
   * Filter the properties of an object
   * @param original - the object that was logged
   * @param source - the object to read: the original or its JSON form
   * @param converted - true if source is not the original
   * @param depth - depth of the object in the record
   * @param state - state of the record
   * @returns the original if nothing changes, a copy otherwise
   */
  protected walkProperties(original: any, source: any, converted: boolean, depth: number, state: WalkState): any {
    const keys = Object.keys(source);
    const limit = Math.min(keys.length, this.options.maxKeys);
    const values: any[] = new Array(limit);
    let changed = converted || keys.length > limit;
    for (let i = 0; i < limit; i++) {
      const key = keys[i];
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      let read: any;
      if (descriptor && "value" in descriptor) {
        read = descriptor.value;
      } else {
        // A getter runs once: the copy holds what it returned
        changed = true;
        try {
          read = source[key];
        } catch {
          values[i] = "[Getter threw]";
          continue;
        }
      }
      values[i] = this.walkEntry(key, read, depth, state);
      changed ||= values[i] !== read;
    }
    if (!changed) {
      return original;
    }
    const copy = emptyNamedCopy(original);
    for (let i = 0; i < limit; i++) {
      Object.defineProperty(copy, keys[i], { value: values[i], enumerable: true, writable: true, configurable: true });
    }
    if (keys.length > limit) {
      copy["…"] = `[${keys.length - limit} more keys]`;
    }
    return copy;
  }

  /**
   * Filter an array
   * @param value - the array
   * @param depth - its depth in the record
   * @param state - state of the record
   * @returns the array if nothing changes, a copy otherwise
   */
  protected walkArray(value: any[], depth: number, state: WalkState): any[] {
    const limit = Math.min(value.length, this.options.maxKeys);
    let copy: any[] | undefined;
    for (let i = 0; i < limit; i++) {
      const safe = this.walk(value[i], depth + 1, state);
      if (safe !== value[i]) {
        copy ??= value.slice(0, limit);
        copy[i] = safe;
      }
    }
    if (value.length > limit) {
      copy ??= value.slice(0, limit);
      copy.push(`[${value.length - limit} more items]`);
    }
    return copy ?? value;
  }

  /**
   * Filter a Map
   * @param value - the map
   * @param depth - its depth in the record
   * @param state - state of the record
   * @returns the map if nothing changes, a copy otherwise
   */
  protected walkMap(value: Map<any, any>, depth: number, state: WalkState): Map<any, any> {
    const copy = new Map();
    let changed = false;
    let count = 0;
    for (const [key, item] of value) {
      if (++count > this.options.maxKeys) {
        copy.set("…", `[${value.size - count + 1} more entries]`);
        changed = true;
        break;
      }
      const safeKey = this.walk(key, depth + 1, state);
      const safe = this.walkEntry(key, item, depth, state);
      changed ||= safe !== item || safeKey !== key;
      copy.set(safeKey, safe);
    }
    return changed ? copy : value;
  }

  /**
   * Filter an Error: its message, stack, cause and properties
   * @param value - the error
   * @param depth - its depth in the record
   * @param state - state of the record
   * @returns the error if nothing changes, a copy of the same class otherwise
   */
  protected walkError(value: Error, depth: number, state: WalkState): Error {
    const hidden: { [key: string]: any } = {};
    let changed = false;
    for (const key of ["message", "stack", "cause", "errors"]) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || descriptor.enumerable) {
        continue;
      }
      const read = (value as any)[key];
      hidden[key] = this.walk(read, depth + 1, state);
      changed ||= hidden[key] !== read;
    }
    const properties = this.walkProperties(value, value, false, depth, state);
    if (!changed && properties === value) {
      return value;
    }
    const copy = Object.create(Object.getPrototypeOf(value));
    for (const key in hidden) {
      Object.defineProperty(copy, key, { value: hidden[key], enumerable: false, writable: true, configurable: true });
    }
    for (const key of Object.keys(properties)) {
      copy[key] = properties[key];
    }
    return copy;
  }
}

let defaultRedactor: Redactor | undefined;

/**
 * Get, or set, the filter used by every output that does not have its own
 * @param redaction - the new filter, its options, or false to turn it off
 * @returns the filter
 */
export function useRedactor(redaction?: Redactor | RedactionOptions | false): Redactor {
  if (redaction !== undefined) {
    defaultRedactor = toRedactor(redaction);
  }
  defaultRedactor ??= new Redactor();
  return defaultRedactor;
}

/**
 * Get a filter from what a configuration gives
 * @param redaction - a filter, its options, or false for one that does nothing
 * @returns the filter
 */
export function toRedactor(redaction: Redactor | RedactionOptions | false): Redactor {
  if (redaction instanceof Redactor) {
    return redaction;
  }
  return new Redactor(redaction === false ? { enabled: false } : redaction);
}
