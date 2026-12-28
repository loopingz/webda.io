import { Stream } from "node:stream";
import { inspect } from "node:util";
import { isSlowPattern } from "./patterncost.js";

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
   * Compared without case and without `-`, `_`, `.`, `:` and spaces, anywhere in a key: `employeeId` also hides
   * `manager_employee_id`
   */
  keys?: string[];
  /**
   * Keys that are never considered sensitive, to turn a built-in key off: only the whole key is compared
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
   * It bounds what a pattern that is slow on some text costs. A match that spans two pieces is missed
   *
   * @default 1024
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
  /** A string must hold one of these characters for the pattern to match, as bits */
  anyFlag?: number;
  /** Number of digits, less than 9 characters apart, a string must hold for the pattern to match */
  digits?: number;
  /** The same expression for a string without escapes, faster */
  plain?: RegExp;
  /** A string must hold one of these for the pattern to match */
  needles?: string[];
  /** Replacement of a match: returning the match keeps it */
  replace: (match: string, ...groups: any[]) => string;
}

/** Kind of a sensitive key */
type KeyKind = "secret" | "card" | "ssn";

/**
 * Build the expression that finds names in the words of a key
 *
 * The words are in lower case, separated by one space. The longest name comes first: `access key id` is not the
 * `id` of an `access key`
 * @param whole - names that start and end with a word
 * @param ends - names that end with a word, and are found in a longer one too: `PGPASSWORD`
 * @returns the expression
 */
const keyNames = (whole: string, ends: string) => new RegExp(`(?:(?:${ends})|(?<![^ ])(?:${whole}))(?![^ ])`, "g");

/** Names of what is sensitive */
const KEY_NAMES: [KeyKind, RegExp][] = [
  [
    "secret",
    keyNames(
      "pin ?(?:codes?|numbers?)|pins?|(?:backup|recovery|verification|sms|otp|mfa) ?codes?|pass(?! through)|x?auth|" +
        "(?:jwt|t?otp|sid|pwd)s?|bearer|session|sig|(?:pg|db|user|root|admin)(?:pass|pwd)",
      "pass ?(?:word|wd|phrase)s?|secret(?: ?ids?| ?keys?|s)?|access ?key ?ids?|session ?ids?|tokens?|authorization|" +
        "cookies?|(?:api|private|encryption|signing|access) ?keys?|credentials?|signatures?"
    )
  ],
  [
    "card",
    keyNames("card(?: ?no)?|pan|cv[vc]s?|cc ?num(?:ber)?|security ?codes?", "credit ?cards?|(?<!dis)card ?numbers?")
  ],
  [
    "ssn",
    keyNames(
      "(?:tax|tax ?payer) ?ids?|i?tins?",
      "(?<!(?<![^ ])(?:i|e|a|le|cla))ssns?|social ?security(?: ?(?:numbers?|num|no))?"
    )
  ]
];

/** Last words of a key that say that its value is about a secret, and is not one. A word that is not here hides it */
const KEY_DESCRIPTORS = new Set(
  (
    "policy label field fields name names title description hint format type types kind size length count total " +
    "remaining limit max min rate ratio usage version algorithm alg encoding engine strength complexity validity " +
    "pattern regex prefix separator index position color url uri endpoint path file filename dir domain ref arn id ids " +
    "identifier expiry expires expire expiration expired ttl age lifetime lifespan timeout duration step at date time " +
    "timestamp ms second seconds minute minutes hour hours day days enabled disabled required allowed supported " +
    "attempts retries status state mode method methods scheme source provider supplier generator options settings " +
    "param parameter parameters attributes scope scopes audience context issuer brand holder network servers " +
    "profiles last4"
  ).split(" ")
);

/** What is counted, not listed: `maxTokens`, `outputTokens`. `pass` is not a plural */
const KEY_COUNT =
  /(?<![^ ])(?:(?:max|min|total|num) (?:[a-z\d]+ )*(?:tokens|secrets|passwords|cookies|keys|credentials|signatures|pins|codes)|(?:input|output|prompt|completion|reasoning|image|audio|remaining) tokens)(?: details)?$/;

/** Words of a key: `userSSNs`, `APIKey`, `client_secret`; `OAuth` is one */
const KEY_WORD = /OAuth|[A-Z]{2,}s(?![a-z])|[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;

/** Names, normalised, that announce a password: any word after them is one */
const PASSWORD_KEY = /pass(?:word|wd|phrase)|pass$|pwd/;

/** A key that is the name of a file: what follows it is a message or a line */
const FILE_NAME = /\.(?:[cm]?[jt]sx?|json[c5]?|ya?ml|toml|ini|conf|env|txt|md|log|pem|html|css|sh|py|go|java|rb|rs)$/i;

/** Schemes of an `Authorization` header */
const AUTHORIZATION_SCHEME =
  /(?:Basic|Bearer|Token|Digest|Negotiate|NTLM|ApiKey|Key|JWT|Hawk|HOBA|Mutual|DPoP|GNAP|AWS4-HMAC-SHA256)[ \t]+/iy;

/** First cookie of a `Cookie` or `Set-Cookie` header */
const COOKIE_PAIR = /[^\s=;,"']{1,128}=/y;

/** Value without quotes */
const PLAIN_VALUE = /[^&#\s"'<>,;]+/y;

/** Dashes, those of a word processor and the minus sign included */
const DASHES = "\\u2010-\\u2015\\u2212-";

/** What separates the groups of a number: blanks, dashes, characters without width, and their form in a URL or a form */
const NUMBER_SEPARATOR = `(?:[ \\t+\\u00a0\\u2007-\\u200d\\u202f\\u2060\\ufeff${DASHES}]|%20|%09|%2[Dd]|\\\\{1,2}t)`;

const HEX = "[\\dA-Fa-f]";

/** A percent sign, encoded up to twice */
const PERCENT = "%(?:25){0,2}";

/** The start of an escape in JSON or in code, as it is or in a URL */
const BACKSLASH = `(?:\\\\|${PERCENT}5[Cc])`;

/** The start of a colour, or of another command, of a terminal */
const TERMINAL = `(?:\\x9b|(?:\\x1b|${BACKSLASH}(?:u001[Bb]|x1[Bb]|033|e)|${PERCENT}1[Bb])(?:\\[|${PERCENT}5[Bb]))[\\d;?]{0,16}`;

/**
 * An escape that ends with a letter or a digit, which is not a part of what follows: `\n`, `\u0020`, `\x20`, `%20`, a
 * colour of a terminal. One that is escaped again ends in the same way. The others end with a sign: `\"`, `&nbsp;`
 */
const ESCAPE = `(?:${TERMINAL}[A-Za-z]|${BACKSLASH}(?:[nrtbf]|u${HEX}{4}|x${HEX}{2})|${PERCENT}${HEX}{2})`;

/** What is before a digit that is inside an escape. After `%` it can be the first one of a number: `LIKE '%4111…'` */
const DIGIT_IN_ESCAPE = `(?:${BACKSLASH}(?:u${HEX}{0,3}|x${HEX}?)|${PERCENT}${HEX}|${TERMINAL})`;

/** What is before a letter or a digit that is inside an escape */
const IN_ESCAPE = `(?:${BACKSLASH}(?=[nrtbf]|u${HEX}{4}|x${HEX}{2})|${PERCENT}|${DIGIT_IN_ESCAPE})`;

/**
 * Where a value can start: at the start of the text, after a character that cannot be a part of it, or after an escape.
 * Every pattern uses it. It looks at a bounded number of characters
 * @param characters - what cannot be before the value: letters and digits for most
 * @returns the source of the expression
 */
const startOf = (characters = "A-Za-z0-9") => `(?:(?<![${characters}])|(?<=${ESCAPE}))`;

/**
 * The same, for a value that can start with any letter or digit: not in the middle of an escape. `%2520` is read as a
 * whole
 * @param characters - what cannot be before the value
 * @returns the source of the expression
 */
const startOfAny = (characters?: string) => `(?<!${IN_ESCAPE}|%25(?=${HEX}{2}))${startOf(characters)}`;

/**
 * Remove from an expression what looks for escapes
 * @param regexp - the expression
 * @returns the expression for a string without a backslash, a percent sign or a control character
 */
function withoutEscapes(regexp: RegExp): RegExp {
  return new RegExp(
    regexp.source
      .replaceAll(`(?<=${ESCAPE})`, "(?!)")
      .replaceAll(IN_ESCAPE, "(?!)")
      .replaceAll(DIGIT_IN_ESCAPE, "(?!)"),
    regexp.flags
  );
}

/** Where a number can start. `%B` is the start of a card track, not of an escape */
const NUMBER_START = `(?=\\d)(?:(?<!${DIGIT_IN_ESCAPE})${startOf("\\d")}|(?<=%[Bb])(?=[\\d -]{13,24}\\^))`;

/** Escapes of a URL, encoded up to twice */
const PERCENT_ESCAPES = new RegExp(`${PERCENT}${HEX}{2}`, "g");

/** All escapes, those of JSON and of a terminal too, as in `%5Cn` */
const ESCAPES = new RegExp(ESCAPE, "g");

/** Groups of digits and what separates them, from an index */
const NUMBER_RUN = new RegExp(`\\d+(?:(?:${NUMBER_SEPARATOR}{1,3}|\\.)\\d+)*`, "y");

/** One separator, or one group of digits */
const NUMBER_PART = new RegExp(`${NUMBER_SEPARATOR}|\\d+`, "g");

/** End of a string that can be the start of a number */
const NUMBER_TAIL = new RegExp(`\\d(?:${NUMBER_SEPARATOR}|\\d|%2?)*$`);

/** Text that a pattern left */
const MARKER = /\[REDACTED:[\w:-]+\]/y;

/** Digits of a fullwidth, Arabic or Persian keyboard */
const OTHER_DIGITS = /[\uff10-\uff19\u0660-\u0669\u06f0-\u06f9]/g;

/** Name that follows a value: `"value": "x", "name": "password"` */
const NAME_AFTER =
  /\\{0,16}["']?\s{0,4},\s{0,4}\\{0,16}["']?(?:name|key)\\{0,16}["']?\s{0,4}:\s{0,4}\\{0,16}["']([\w .-]{1,64})\\{0,16}["']/iy;

/** Headers whose value is a URL: its query string holds codes and tokens */
const URL_HEADERS = /^(?:referer|location|content-location|:path)$/i;

/** Method that gives what `util.inspect` shows of an object */
const INSPECT = inspect.custom;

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
  LETTER_B = 256,
  LETTER_A = 512,
  ESCAPE_SIGN = 1024;
const CHAR_FLAGS = new Uint16Array(128);
CHAR_FLAGS[66] = CHAR_FLAGS[98] = LETTER_B;
CHAR_FLAGS[65] = LETTER_A;
CHAR_FLAGS[27] = CHAR_FLAGS[37] = CHAR_FLAGS[92] = ESCAPE_SIGN;
CHAR_FLAGS[45] = DASH;
CHAR_FLAGS[46] = DOT;
CHAR_FLAGS[64] = AT;
CHAR_FLAGS[58] = COLON;
CHAR_FLAGS[61] = EQUAL;
CHAR_FLAGS[34] = CHAR_FLAGS[39] = QUOTE;
CHAR_FLAGS[95] = UNDERSCORE;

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
 * Check that digits are a payment card number: the prefix and length of a scheme, and the check digit
 * @param digits - the digits only
 * @returns true if a card can have it
 */
export function isCardNumber(digits: string): boolean {
  const length = digits.length;
  if (length < 13 || length > 19) {
    return false;
  }
  const prefix = Number(digits.substring(0, 4));
  let known: boolean;
  if (prefix < 2000) {
    return false;
  } else if (prefix < 3000) {
    // Mir, then Mastercard, then an old range of JCB
    known =
      (prefix >= 2200 && prefix <= 2204 && length >= 16) ||
      (prefix >= 2221 && prefix <= 2720 && length === 16) ||
      (prefix === 2131 && length === 15);
  } else if (prefix < 4000) {
    // American Express, JCB, Diners
    const two = Math.floor(prefix / 100);
    known =
      two === 34 || two === 37
        ? length === 15
        : two === 35
          ? length >= 16
          : (two === 30 || two === 36 || two >= 38) && length >= 14;
  } else if (prefix < 5000) {
    known = length === 13 || length === 16 || length >= 18;
  } else if (prefix < 6000) {
    // Mastercard, then Maestro and the national schemes
    known = prefix >= 5100 && prefix < 5600 ? length === 16 : prefix < 5900;
  } else {
    // Discover, UnionPay, Maestro, RuPay, Troy
    known = prefix < 7000 || (prefix >= 8100 && prefix < 8300 && length >= 16) || (prefix === 9792 && length === 16);
  }
  return known && luhn(digits);
}

/**
 * Tell if a character can be in the name of a key written in a string
 * @param code - the code of the character
 * @returns true for letters, digits and `_ - . % [ ]`
 */
function isKeyCharacter(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 93 && code !== 92) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 45 ||
    code === 46 ||
    code === 37
  );
}

/**
 * Tell if what follows a character can be the end of an escape
 * @param code - the code of the character before a key
 * @returns true for a backslash, and for what starts or separates the numbers of a colour of a terminal
 */
function startsInEscape(code: number): boolean {
  return code === 92 || code === 0x1b || code === 0x9b || code === 59;
}

/**
 * Find where a key starts when an escape is before it
 * @param value - the string
 * @param start - where the characters of the key start, those of the escape included
 * @param end - where the key ends
 * @returns the index after the escape, `start` if there is none
 */
function afterEscape(value: string, start: number, end: number): number {
  const from = Math.max(0, start - 32);
  for (const match of value.substring(from, end).matchAll(ESCAPES)) {
    if (from + match.index + match[0].length > start) {
      return from + match.index < start ? from + match.index + match[0].length : start;
    }
  }
  return start;
}

/**
 * Find where a quoted value ends
 *
 * JSON inside a string of another JSON has its quotes escaped once per level: the value ends at the next quote with as
 * many backslashes as the first one, those that end the value itself not counted
 * @param value - the string
 * @param start - where the value starts, after its quote
 * @param quote - the quote
 * @param escapes - number of backslashes before the first quote
 * @returns the index after the last character of the value, the end of the string if it is not closed
 */
function endOfQuoted(value: string, start: number, quote: string, escapes: number): number {
  for (let at = value.indexOf(quote, start); at >= 0; at = value.indexOf(quote, at + 1)) {
    let count = 0;
    while (at - count > start && value.charCodeAt(at - count - 1) === 92) {
      count++;
    }
    if (count < escapes || count % (2 * (escapes + 1)) === escapes) {
      return at - Math.min(count, escapes);
    }
  }
  return value.length;
}

/**
 * Find the object or the array written at an index
 * @param value - the string
 * @param from - where to look for it, spaces skipped
 * @returns where it starts and ends, the end of the string if it is not closed or too deep, undefined if there is none
 */
function findStructure(value: string, from: number): [number, number] | undefined {
  let start = from;
  while (start - from < 4 && value[start] === " ") {
    start++;
  }
  if ((value[start] !== "{" && value[start] !== "[") || value.startsWith("[REDACTED:", start)) {
    return undefined;
  }
  let depth = 0;
  const part = /[{}[\]"']/g;
  part.lastIndex = start;
  // A bound on the depth: a value in a value is read once per level
  for (let match = part.exec(value); match && depth <= 10; match = part.exec(value)) {
    const at = match.index;
    if (match[0] === "{" || match[0] === "[") {
      depth++;
    } else if (match[0] === "}" || match[0] === "]") {
      if (--depth === 0) {
        return [start, at + 1];
      }
    } else {
      let escapes = 0;
      while (value.charCodeAt(at - escapes - 1) === 92) {
        escapes++;
      }
      part.lastIndex = endOfQuoted(value, at + 1, match[0], escapes) + escapes + 1;
    }
  }
  return [start, value.length];
}

/**
 * Count the objects opened between two indexes
 * @param value - the string
 * @param from - the first index
 * @param to - the last one
 * @returns 0 if both are in the same object, more if the second is in an object inside, -1 if they are apart
 */
function nestingAfter(value: string, from: number, to: number): number {
  if (to - from > 512) {
    return -1;
  }
  let depth = 0;
  for (let i = from; i < to; i++) {
    if (value[i] === "{") {
      depth++;
    } else if (value[i] === "}" && --depth < 0) {
      return -1;
    }
  }
  return depth;
}

/**
 * Remove the query string of a URL
 * @param url - the URL or path
 * @returns the URL up to its query string or fragment, and the names of its parameters
 */
function withoutQuery(url: string): { url: string; query?: string[] } {
  const [path, search] = url.split("#", 1)[0].split("?", 2);
  return search ? { url: path, query: [...new Set(new URLSearchParams(search).keys())] } : { url: path };
}

/**
 * Tell if an object has no class
 * @param value - the object
 * @returns true for a literal
 */
function isPlain(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/**
 * Get the enumerable keys of an object, symbols included
 * @param value - the object
 * @returns its keys
 */
function getKeys(value: object): (string | symbol)[] {
  const keys = Object.keys(value);
  const symbols = Object.getOwnPropertySymbols(value);
  return symbols.length
    ? [...keys, ...symbols.filter(key => Object.prototype.propertyIsEnumerable.call(value, key))]
    : keys;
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
 *
 * It only reads the source: the patterns it lets through are measured, see `isSlowPattern`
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

/** Milliseconds a custom pattern can take on one piece of a hostile string */
const CUSTOM_PATTERN_BUDGET = 25;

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
    copy.prototype = Object.create(null, {
      constructor: { value: copy, enumerable: false },
      // A logger that writes text calls it
      toString: { value: () => "[object Object]", enumerable: false }
    });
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
  /** The same, in the words of a longer key */
  protected extraNames: [KeyKind, RegExp][];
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
   * @throws Error if a custom pattern is not a regular expression, or is too slow on the hostile text it is tried on
   */
  constructor(options: RedactionOptions = {}) {
    this.enabled = options.enabled !== false;
    this.options = {
      keepCardLast4: options.keepCardLast4 ?? false,
      maxDepth: options.maxDepth ?? 10,
      maxKeys: options.maxKeys ?? 1000,
      maxNodes: options.maxNodes ?? 10000,
      maxStringLength: options.maxStringLength ?? 16384,
      customPatternMaxLength: options.customPatternMaxLength ?? 1024
    };
    this.extraKeys = new Set((options.keys ?? []).map(k => Redactor.normalizeKey(k)));
    this.extraNames = [...this.extraKeys]
      .filter(k => /^[a-z\d]+$/.test(k))
      .map(k => ["secret", keyNames([...k].join(" ?"), "(?!)")]);
    this.allowKeys = new Set((options.allowKeys ?? []).map(k => Redactor.normalizeKey(k)));
    const configured = options.patterns ?? {};
    this.patterns = this.getBuiltInPatterns()
      .filter(p => {
        const setting = configured[p.name];
        return OPT_IN.includes(p.name) ? setting === true : setting !== false;
      })
      .map(p => ({
        ...p,
        plain: withoutEscapes(p.regexp),
        flags: p.flags ?? 0,
        anyFlag: p.anyFlag ?? 0,
        digits: p.digits ?? 0
      }));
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
      const flags = [...new Set((definition.flags ?? "") + "g")].join("");
      const regexp = new RegExp(definition.pattern, flags);
      if (isSlowPattern(definition.pattern, flags, this.options.customPatternMaxLength, CUSTOM_PATTERN_BUDGET)) {
        throw new Error(
          `Redaction pattern '${name}' takes too long on some text: remove its nested or overlapping repetitions`
        );
      }
      const replacement = definition.replacement ?? `[REDACTED:${name}]`;
      this.customPatterns.push({
        name,
        regexp,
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
    if (key.length <= 64 && !this.allowKeys.has(Redactor.normalizeKey(key))) {
      kind = this.extraKeys.has(Redactor.normalizeKey(key)) ? "secret" : this.readKeyWords(key);
    }
    if (this.keyCache.size >= 5000) {
      this.keyCache.clear();
    }
    this.keyCache.set(key, kind);
    return kind;
  }

  /**
   * Find what a key holds from its words: `DB_PASSWORD_PROD` is a password, `passwordPolicy` is not
   * @param key - the key
   * @returns the kind of data it holds, undefined if it is not sensitive
   */
  protected readKeyWords(key: string): KeyKind | undefined {
    if (key.includes("%")) {
      // `%5Cnpin`: a new line, then `pin`. `%5Ctoken`: a backslash, then `token`
      return (
        this.readKeyWords(key.replace(ESCAPES, " ").replaceAll("%", " ")) ??
        this.readKeyWords(key.replace(PERCENT_ESCAPES, " ").replaceAll("%", " "))
      );
    }
    const words = (key.match(KEY_WORD) ?? [])
      .join(" ")
      .toLowerCase()
      .replace(/last 4$/, "last4")
      // `password_policy_2` is a policy too
      .replace(/(?: \d+)+$/, "");
    // `tokensById` holds tokens, `tokenCountByUser` holds counts: what is before tells, when it names a secret
    const by = words.lastIndexOf(" by ");
    const holder = by > 0 ? words.substring(0, by) : words;
    return this.matchKeyWords(KEY_NAMES.some(([, names]) => holder.search(names) >= 0) ? holder : words);
  }

  /**
   * Find what words name
   * @param words - words in lower case, separated by a space
   * @returns the kind of data, undefined if it is not sensitive
   */
  protected matchKeyWords(words: string): KeyKind | undefined {
    if (KEY_COUNT.test(words)) {
      return undefined;
    }
    const isDescribed = KEY_DESCRIPTORS.has(words.substring(words.lastIndexOf(" ") + 1));
    for (const [kind, names] of [...this.extraNames, ...KEY_NAMES]) {
      const found = [...words.matchAll(names)].at(-1);
      // The `id` of `session id` is a part of the name
      if (found && (!isDescribed || found.index + found[0].length === words.length)) {
        return kind;
      }
    }
    return undefined;
  }

  /**
   * Get what replaces a payment card number
   * @param digits - its digits
   * @returns the marker
   */
  protected cardMarker(digits: string): string {
    return this.options.keepCardLast4 ? `[REDACTED:card:${digits.slice(-4)}]` : "[REDACTED:card]";
  }

  /**
   * Replace the payment card numbers in digits that follow a percent sign
   *
   * `%20` and `%2520` are escapes, `%4111` is the start of a number: each reading is tried, the one that hides the most
   * digits is kept
   * @param run - groups of digits and what separates them
   * @returns the run without the card numbers
   */
  protected replaceCardsAfterPercent(run: string): string {
    let result = run;
    let fewest = Infinity;
    for (const skip of [6, 4, 2, 0]) {
      if (skip < 4 || run.startsWith("25".repeat(skip / 2 - 1))) {
        const safe = this.replaceCards(run.substring(skip));
        const left = safe.replace(/\[REDACTED:card(?::\d{4})?\]|\D/g, "").length;
        // The digits of an escape do not count, unless nothing is found after them
        if (left < fewest && safe !== run.substring(skip)) {
          fewest = left;
          result = run.substring(0, skip) + safe;
        }
      }
    }
    return result;
  }

  /**
   * Replace the payment card numbers in groups of digits
   *
   * What surrounds a card number, an amount, a date, an expiry or a code, can look like a part of it: every sequence of
   * groups of the right length is tried, and everything that belongs to one that fits is replaced.
   * @param run - groups of digits and what separates them
   * @returns the groups that are not in a card number, and the markers
   */
  protected replaceCards(run: string): string {
    const groups = [...run.matchAll(NUMBER_PART)].filter(part => part[0][0] >= "0" && part[0][0] <= "9");
    const digits = groups.map(group => group[0]).join("");
    let result = "";
    let written = 0;
    // The numbers found that overlap, as one range of the string
    let start = -1;
    let end = -1;
    let single = "";
    /** Write the marker of the last range */
    const flush = () => {
      if (start >= 0) {
        result += run.substring(written, start) + (single ? this.cardMarker(single) : "[REDACTED:card]");
        written = end;
      }
    };
    for (let i = 0, offset = 0; i < groups.length; offset += groups[i][0].length, i++) {
      for (let j = i, length = 0; j < groups.length; j++) {
        length += groups[j][0].length;
        if (length > 19) {
          break;
        }
        // Fewer than four digits first is a list of small numbers, unless the whole run has the length of a card
        const possible = length >= 13 && (groups[i][0].length >= 4 || length === digits.length);
        // A file with columns of fixed width pads it with zeros
        const candidate = digits.substring(offset, offset + length).replace(/^0+/, "");
        if (!possible || !isCardNumber(candidate)) {
          continue;
        }
        const from = groups[i].index;
        const to = groups[j].index + groups[j][0].length;
        if (from < end) {
          // Which one is the card is not known: none of its digits can be shown
          end = Math.max(end, to);
          single = "";
        } else {
          flush();
          start = from;
          end = to;
          single = candidate;
        }
      }
    }
    flush();
    return result + run.substring(written);
  }

  /**
   * Replace the values of the sensitive keys written in a string: `key=value`, `key: value`, `"key": "value"`, also in
   * JSON inside a JSON string
   *
   * It starts from the separators and reads the name before each: the time grows with the length of the string
   * @param value - the string
   * @returns the string without these values
   */
  protected redactPairs(value: string): string {
    const separator = /[=:]/g;
    let result = "";
    let written = 0;
    // The last `"name": "password"`, for the value that comes with it
    let named: { name: string; end: number } | undefined;
    for (let match = separator.exec(value); match; match = separator.exec(value)) {
      const at = match.index;
      MARKER.lastIndex = at - "[REDACTED".length;
      if (at >= "[REDACTED".length && MARKER.test(value)) {
        separator.lastIndex = MARKER.lastIndex;
        continue;
      }
      let nameEnd = at;
      while (nameEnd > written && at - nameEnd < 4 && value[nameEnd - 1] === " ") {
        nameEnd--;
      }
      const spaced = nameEnd < at;
      const quoted = value[nameEnd - 1] === '"' || value[nameEnd - 1] === "'";
      if (quoted) {
        nameEnd--;
        while (nameEnd > written && value.charCodeAt(nameEnd - 1) === 92) {
          nameEnd--;
        }
      }
      let nameStart = nameEnd;
      while (nameStart > written && nameEnd - nameStart <= 64 && isKeyCharacter(value.charCodeAt(nameStart - 1))) {
        nameStart--;
      }
      // What follows a marker is not a key
      if (value[nameStart - 1] === ":" && value.startsWith("[REDACTED", nameStart - 10)) {
        continue;
      }
      let key = value.substring(nameStart, nameEnd);
      let kind: KeyKind | undefined;
      const rest = startsInEscape(value.charCodeAt(nameStart - 1)) ? afterEscape(value, nameStart, nameEnd) : nameStart;
      if (rest > nameStart && rest < nameEnd) {
        // `\npin=1234`: the `n` is not a part of the key, unless it is one with it: `C:\token`
        kind = this.getKeyKind(value.substring(rest, nameEnd));
        if (kind) {
          key = value.substring(rest, nameEnd);
          nameStart = rest;
        }
      }
      kind ??= key === "" ? undefined : this.getKeyKind(key);
      let isPair = false;
      if (!kind) {
        const role = key.toLowerCase();
        if (role === "name" || role === "key") {
          const name = this.readQuoted(value, at + 1, 64);
          if (name && this.getKeyKind(name.text)) {
            named = { name: name.text, end: name.end };
          } else if (named && nestingAfter(value, named.end, at) <= 0) {
            // The name of an object inside the pair is not the one of the pair
            named = undefined;
          }
        } else if (role === "value") {
          const nesting = named ? nestingAfter(value, named.end, at) : -1;
          key = (nesting === 0 ? named!.name : this.findNameAfter(value, at + 1)) ?? "";
          named = nesting > 0 ? named : undefined;
          kind = key === "" ? undefined : this.getKeyKind(key);
          isPair = true;
        }
      }
      if (!kind) {
        continue;
      }
      const range =
        (isPair || quoted ? findStructure(value, at + 1) : undefined) ??
        this.findValue(value, at, key, spaced, quoted ? "" : value[nameStart - 1], kind);
      if (range) {
        result += `${value.substring(written, range[0])}[REDACTED:${kind}]`;
        written = separator.lastIndex = range[1];
      }
    }
    return result + value.substring(written);
  }

  /**
   * Read a short quoted text
   * @param value - the string
   * @param from - where to look for it, spaces skipped
   * @param limit - its longest length
   * @returns the text and the index after it, undefined if there is none
   */
  protected readQuoted(value: string, from: number, limit: number): { text: string; end: number } | undefined {
    const part = value.substring(from, from + limit + 40);
    const open = /^\s{0,4}(\\{0,16})(["'])/.exec(part);
    if (!open) {
      return undefined;
    }
    const end = endOfQuoted(part, open[0].length, open[2], open[1].length);
    return end < part.length ? { text: part.substring(open[0].length, end), end: from + end } : undefined;
  }

  /**
   * Get the name written after a value
   * @param value - the string
   * @param from - where the value starts
   * @returns the name, undefined if there is none
   */
  protected findNameAfter(value: string, from: number): string | undefined {
    const structure = findStructure(value, from);
    if (structure) {
      NAME_AFTER.lastIndex = structure[1];
    } else {
      const [blank, escapes, quote] = /^\s{0,4}(\\{0,16})(["']?)/.exec(value.substring(from, from + 24))!;
      NAME_AFTER.lastIndex = quote
        ? endOfQuoted(value, from + blank.length, quote, escapes.length)
        : from + /^\s{0,4}[\w.-]{0,64}/.exec(value.substring(from, from + 70))![0].length;
    }
    return NAME_AFTER.exec(value)?.[1];
  }

  /**
   * Find the value that follows a sensitive key in a string
   * @param value - the string
   * @param at - index of the separator
   * @param key - the key
   * @param spaced - true if a space is before the separator
   * @param before - the character before the key, if the key is not quoted
   * @param kind - what the key holds
   * @returns where the value starts and ends, undefined if this is not a value to hide
   */
  protected findValue(
    value: string,
    at: number,
    key: string,
    spaced: boolean,
    before: string | undefined,
    kind: KeyKind
  ): [number, number] | undefined {
    let start = at + 1;
    while (start - at <= 4 && (value[start] === " " || value[start] === "\t")) {
      start++;
    }
    const isColon = value[at] === ":";
    // A comparison, an arrow function, a URL whose scheme or host is a key, a file named after one
    if (
      isColon
        ? value.startsWith("//", start) || before === "/" || before === "\\" || FILE_NAME.test(key)
        : value[start] === "=" || value[start] === ">"
    ) {
      return undefined;
    }
    let escapes = 0;
    while (value.charCodeAt(start + escapes) === 92) {
      escapes++;
    }
    const quote = value[start + escapes];
    if (quote === '"' || quote === "'") {
      start += escapes + 1;
      const end = endOfQuoted(value, start, quote, escapes);
      MARKER.lastIndex = start;
      return end > start && !(MARKER.test(value) && MARKER.lastIndex === end) ? [start, end] : undefined;
    }
    MARKER.lastIndex = start;
    if (MARKER.test(value)) {
      // The start of the value looked like a number: the rest is hidden too
      PLAIN_VALUE.lastIndex = MARKER.lastIndex;
      const rest = PLAIN_VALUE.exec(value)?.[0] ?? "";
      const end = MARKER.lastIndex + rest.replace(/[^\p{L}\p{N}]+$/u, "").length;
      return end > MARKER.lastIndex ? [start, end] : undefined;
    }
    if (value[start] === "[") {
      if (!/\[\s{0,4}(?:\\{0,16}["']|\d)/y.test(value.substring(start, start + 24))) {
        // What inspect shows of an object
        return undefined;
      }
      const end = value.indexOf("]", start);
      return [start, end < 0 ? value.length : end + 1];
    }
    const isTight = !isColon && !spaced && start === at + 1;
    // Before the value is read: these can be repeated many times in it
    if (
      value[start] === "{" ||
      (!isTight && /^(?:true|false|null|undefined)\b/.test(value.substring(start, start + 10)))
    ) {
      return undefined;
    }
    PLAIN_VALUE.lastIndex = start;
    const text = PLAIN_VALUE.exec(value)?.[0];
    if (!text) {
      return undefined;
    }
    NUMBER_RUN.lastIndex = start;
    if (kind !== "secret" && NUMBER_RUN.test(value)) {
      // All its groups, also when it is not a number that exists
      return [start, Math.max(NUMBER_RUN.lastIndex, isTight ? start + text.length : 0)];
    }
    if (isTight) {
      return [start, start + text.length];
    }
    const name = Redactor.normalizeKey(key);
    if (name.endsWith("authorization")) {
      AUTHORIZATION_SCHEME.lastIndex = start;
      const scheme = AUTHORIZATION_SCHEME.exec(value)?.[0];
      if (scheme) {
        start += scheme.length;
        return value.startsWith("[REDACTED:", start) ? undefined : this.findEndOfLine(value, start, before);
      }
    } else if (name.endsWith("cookie")) {
      COOKIE_PAIR.lastIndex = start;
      if (COOKIE_PAIR.test(value)) {
        return this.findEndOfLine(value, start, before);
      }
    }
    // `Invalid token: expected string` is a sentence
    if (/^[A-Za-z]+[.!?:)}]*$/.test(text) && !PASSWORD_KEY.test(name)) {
      return undefined;
    }
    return [start, start + text.replace(/[)}\]]+$/, "").length];
  }

  /**
   * Get the rest of a line, or of the quoted text a header is in
   * @param value - the string
   * @param start - where the value starts
   * @param before - the character before the name of the header
   * @returns where the value starts and ends
   */
  protected findEndOfLine(value: string, start: number, before: string | undefined): [number, number] | undefined {
    const end = before === '"' || before === "'" ? /["'\r\n]|$/g : /[\r\n]|$/g;
    end.lastIndex = start;
    const at = end.exec(value)!.index;
    return at > start ? [start, at] : undefined;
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
        regexp:
          /-----BEGIN((?:[A-Z0-9 +]|%20){1,40})PRIVATE( |\+|%20)KEY-----[\s\S]*?(?:-----END\1PRIVATE\2KEY-----|$)/g,
        flags: DASH,
        needles: ["KEY-----"],
        replace: marker("private-key")
      },
      {
        name: "jwt",
        // An encrypted one: five parts, the second can be empty. First: it can start like a signed one
        regexp: new RegExp(`(?=eyJ)${startOf()}eyJ[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]*(?:\\.[A-Za-z0-9_-]+){3}`, "g"),
        flags: DOT,
        needles: ["eyJ"],
        replace: marker("jwt")
      },
      {
        name: "jwt",
        regexp: new RegExp(`(?=eyJ)${startOf()}eyJ[A-Za-z0-9_-]{5,}\\.eyJ[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]*`, "g"),
        flags: DOT,
        needles: ["eyJ"],
        replace: marker("jwt")
      },
      {
        name: "authorization",
        regexp: new RegExp(
          `(?=b)${startOf()}(Bearer|Basic)((?:[\\s+]|\\\\|${ESCAPE}){1,8})([A-Za-z0-9._~+/=-]{8,})`,
          "gi"
        ),
        flags: LETTER_B,
        // A word in lowercase is the rest of a sentence, not a credential
        replace: (match, scheme, space, value) =>
          /^[a-z]+$/.test(value) ? match : `${scheme}${space}[REDACTED:credential]`
      },
      {
        name: "urlCredentials",
        // The password can hold `@`, or `/` when what is before it is not a port
        regexp: new RegExp(
          `${startOfAny()}([a-z][a-z0-9+.-]{1,30}://[^\\s:@/?#]{0,256}:)(?:[^\\s/?#]{1,512}|(?!\\d{1,5}[/?#])[^\\s@"'<>]{1,512})@`,
          "gi"
        ),
        flags: AT | COLON,
        needles: ["://"],
        replace: (_match, prefix) => `${prefix}[REDACTED:credential]@`
      },
      {
        name: "urlCredentials",
        // A token alone, not the name of a user
        regexp: new RegExp(`${startOfAny()}([a-z][a-z0-9+.-]{1,30}://)([^\\s:@/?#]{10,512})@`, "gi"),
        flags: AT | COLON,
        needles: ["://"],
        replace: (match, scheme, user) =>
          /\d/.test(user) && /[a-z]/i.test(user) ? `${scheme}[REDACTED:credential]@` : match
      },
      {
        name: "aws",
        regexp: new RegExp(`(?=A[KS]IA)${startOf("A-Z0-9")}(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])`, "g"),
        flags: LETTER_A,
        needles: ["AKIA", "ASIA"],
        replace: marker("aws-key")
      },
      {
        name: "github",
        regexp: new RegExp(`(?=g)${startOf()}(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})`, "g"),
        flags: UNDERSCORE,
        needles: ["gh", "github_pat_"],
        replace: marker("github-token")
      },
      {
        name: "slack",
        regexp: new RegExp(`(?=xox)${startOf()}xox[abeprs]-[A-Za-z0-9-]{10,255}`, "g"),
        flags: DASH,
        needles: ["xox"],
        replace: marker("slack-token")
      },
      {
        name: "stripe",
        regexp: new RegExp(`(?=[sr]k_)${startOf()}[sr]k_live_[A-Za-z0-9]{16,255}`, "g"),
        flags: UNDERSCORE,
        needles: ["k_live_"],
        replace: marker("stripe-key")
      },
      {
        name: "google",
        regexp: new RegExp(`(?=AIza)${startOf()}AIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9])`, "g"),
        flags: LETTER_A,
        needles: ["AIza"],
        replace: marker("google-key")
      },
      {
        name: "apiKey",
        // Of model providers, npm and GitLab
        regexp: new RegExp(
          `(?=sk-|glpat-|npm_)${startOf()}(?:sk-[A-Za-z0-9_-]{20,255}|glpat-[A-Za-z0-9_-]{20,255}(?:\\.[A-Za-z0-9_-]{2,20}){0,2}|npm_[A-Za-z0-9]{36}(?![A-Za-z0-9]))`,
          "g"
        ),
        anyFlag: DASH | UNDERSCORE,
        needles: ["sk-", "glpat-", "npm_"],
        // `sk-` also starts names: their words are short, and have no digit in them
        replace: match =>
          !match.startsWith("sk-") ||
          match.split(/[-_]/).some(part => part.length >= 16 && /\d/.test(part)) ||
          (match.length >= 40 && /\d/.test(match) && /[A-Z]/.test(match))
            ? "[REDACTED:api-key]"
            : match
      },
      {
        name: "card",
        // Not the decimals of a ratio
        regexp: new RegExp(`${NUMBER_START}(?<!(?<!\\d)0\\.)\\d(?:${NUMBER_SEPARATOR}{0,3}\\d){12,}`, "g"),
        digits: 13,
        replace: (match, offset, text) =>
          text[offset - 1] === "%" ? this.replaceCardsAfterPercent(match) : this.replaceCards(match)
      },
      {
        name: "card",
        // Dots separate too many other numbers: only the groups of a card are read
        regexp: new RegExp(
          `${NUMBER_START}(?<!\\d\\.)\\d{4}\\.(?:\\d{4}\\.\\d{4}\\.(?:\\d{4}(?:\\.\\d{3})?|\\d)|\\d{6}\\.\\d{4,5})(?!\\.?\\d)`,
          "g"
        ),
        flags: DOT,
        digits: 13,
        replace: match => {
          const digits = match.replaceAll(".", "");
          return isCardNumber(digits) ? this.cardMarker(digits) : match;
        }
      },
      {
        name: "ssn",
        regexp: new RegExp(
          `${NUMBER_START}(?<!\\d[.${DASHES}])(\\d{3})((?: |%20)?[${DASHES}](?: |%20)?|[ .+\\u00a0\\u202f]|%20|%2[Dd])(\\d{2})\\2(\\d{4})(?!\\d|\\.\\d|[${DASHES}]\\d{3})`,
          "g"
        ),
        digits: 9,
        replace: (match, area, _sep, group, serial) => (isSsn(area, group, serial) ? "[REDACTED:ssn]" : match)
      },
      {
        name: "ssn",
        // Nine digits are any number, unless the text says what they are
        regexp: new RegExp(
          `(?=[sti])${startOf()}(?:ssns?|social(?:[ _-]|${ESCAPE})?security|tax(?:[ _-]|${ESCAPE})?id|itin|tin)(?:(?:[ _-]|${ESCAPE})?(?:numbers?|num|no)(?![A-Za-z]))?(?:(?:${ESCAPE}|\\W|_){1,6}|(?:\\s|${ESCAPE}){1,2}is(?:\\s|${ESCAPE}){1,2})\\d{9}(?!\\d)(?:[,;]? ?\\d{9}(?!\\d))*`,
          "gi"
        ),
        digits: 9,
        replace: match => match.replace(/\d{9}/g, "[REDACTED:ssn]")
      },
      {
        name: "ssnBare",
        regexp: new RegExp(`${NUMBER_START}(\\d{3})(\\d{2})(\\d{4})(?!\\d)`, "g"),
        digits: 9,
        replace: (match, area, group, serial) => (isSsn(area, group, serial) ? "[REDACTED:ssn]" : match)
      },
      {
        name: "keyValue",
        // After the patterns of numbers: a value ends at a space, a number does not
        anyFlag: COLON | EQUAL,
        regexp: /^[\s\S]+$/,
        replace: value => this.redactPairs(value)
      },
      {
        name: "iban",
        regexp: new RegExp(
          `(?=[A-Z]{2}\\d)${startOf()}[A-Z]{2}\\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?(?![A-Za-z0-9])`,
          "g"
        ),
        digits: 2,
        replace: match => (isIban(match) ? "[REDACTED:iban]" : match)
      },
      {
        name: "email",
        regexp: new RegExp(
          `${startOfAny("A-Za-z0-9._+-")}[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\\.[A-Za-z0-9-]{1,63}){1,8}`,
          "g"
        ),
        flags: AT | DOT,
        replace: marker("email")
      },
      {
        name: "phone",
        regexp: new RegExp(
          `(?=[+(\\d])${startOfAny()}(?:\\+[1-9](?:(?:[ .-]|%20)?\\d){7,14}|(?:\\(\\d{3}\\)|\\d{3})(?:[ .-]|%20)\\d{3}(?:[ .-]|%20)\\d{4})(?!\\d)`,
          "g"
        ),
        digits: 8,
        replace: marker("phone")
      },
      {
        name: "entropy",
        regexp: new RegExp(`${startOfAny("A-Za-z0-9+/_=-")}[A-Za-z0-9+/_=-]{32,}`, "g"),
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
    if (!this.enabled || value.length < 5) {
      return value;
    }
    let result = value;
    let cut = 0;
    if (result.length > this.options.maxStringLength) {
      cut = result.length - this.options.maxStringLength;
      result = result.substring(0, this.options.maxStringLength);
      // Half a number is not recognised
      const tail = NUMBER_TAIL.exec(result.slice(-256))?.[0].length ?? 0;
      if (tail) {
        result = result.substring(0, result.length - tail);
        cut += tail;
      }
    }
    let flags = 0;
    // The most digits that are near each other: the lines of a stack are not
    let digits = 0;
    let near = 0;
    let lastDigit = 0;
    let otherDigits = 0;
    for (let i = 0; i < result.length; i++) {
      const code = result.charCodeAt(i);
      if (code >= 48 && code <= 57) {
        near = i - lastDigit < 9 ? near + 1 : 1;
        lastDigit = i;
        digits = near > digits ? near : digits;
      } else if (code < 128) {
        flags |= CHAR_FLAGS[code];
      } else if (
        code >= 0xff10 ? code <= 0xff19 : (code >= 0x660 && code <= 0x669) || (code >= 0x6f0 && code <= 0x6f9)
      ) {
        otherDigits++;
      } else if (code === 0x9b) {
        flags |= ESCAPE_SIGN;
      }
    }
    if (otherDigits >= 9) {
      const usual = result.replace(OTHER_DIGITS, digit => String.fromCharCode(48 + (digit.charCodeAt(0) & 0xf)));
      const safe = this.redactString(usual);
      if (safe !== usual) {
        return cut ? `${safe}… [${cut} more characters]` : safe;
      }
    }
    const patterns = this.patterns;
    for (let p = 0; p < patterns.length; p++) {
      const pattern = patterns[p];
      if (
        (flags & pattern.flags!) !== pattern.flags ||
        digits < pattern.digits! ||
        (pattern.anyFlag !== 0 && (flags & pattern.anyFlag!) === 0)
      ) {
        continue;
      }
      let found = pattern.needles === undefined;
      for (let i = 0; !found && i < pattern.needles!.length; i++) {
        found = result.includes(pattern.needles![i]);
      }
      if (found) {
        result = result.replace(flags & ESCAPE_SIGN ? pattern.regexp : pattern.plain!, pattern.replace);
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
    for (let i = 0, end: number; i < value.length; i = end) {
      end = i + size;
      if (end < value.length) {
        // A match without a space is not cut when a space is near
        const space = value.lastIndexOf(" ", end - 1);
        end = space > end - Math.min(128, size / 2) ? space + 1 : end;
      }
      let piece = value.substring(i, end);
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
    const name = typeof key === "symbol" ? key.description : key;
    if (typeof name === "string") {
      const kind = this.getKeyKind(name);
      if (kind) {
        const type = typeof value;
        if (
          (type === "string" && value !== "") ||
          (type === "object" && value !== null) ||
          type === "bigint" ||
          type === "number"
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
        return isCardNumber(digits) && this.isPatternOn("card") ? this.cardMarker(digits) : value;
      }
      return value;
    } else if (type === "function") {
      // Its properties would be printed
      return Object.keys(value).length ? `[Function: ${value.name || "anonymous"}]` : value;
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
   * Tell if a built-in pattern is used
   * @param name - its name
   * @returns false if the configuration turned it off
   */
  protected isPatternOn(name: string): boolean {
    return this.patterns.some(pattern => pattern.name === name);
  }

  /**
   * Get the short form of an HTTP request or response, of Node or of fetch: their properties hold the raw headers, the
   * query string and the connection
   * @param value - any instance of a class
   * @param depth - its depth in the record
   * @param state - state of the record
   * @returns its method, path, status and filtered headers, undefined if it is something else
   */
  protected walkHttp(value: any, depth: number, state: WalkState): any {
    const form: { [key: string]: any } = {};
    let headers: any;
    if (value instanceof Stream) {
      const node = value as any;
      const isIncoming = "rawHeaders" in node;
      if (!isIncoming && typeof node.getHeaders !== "function") {
        return undefined;
      }
      // A response knows its request
      const request = isIncoming || node.method ? node : (node.req ?? {});
      const target = request.url || request.path;
      form.method = request.method ?? undefined;
      if (typeof target === "string") {
        const { url, query } = withoutQuery(target);
        form.path = this.redactString(url);
        form.query = query;
      }
      form.status = node.statusCode ?? undefined;
      headers = isIncoming ? node.headers : node.getHeaders();
    } else {
      const tag = Object.prototype.toString.call(value);
      if ((tag !== "[object Request]" && tag !== "[object Response]") || typeof value.headers?.entries !== "function") {
        return undefined;
      }
      form.method = value.method;
      form.status = value.status;
      if (value.url) {
        const { url, query } = withoutQuery(value.url);
        form.url = this.redactString(url);
        form.query = query;
      }
      headers = Object.fromEntries(value.headers.entries());
    }
    form.headers = this.walkHeaders(headers, depth + 1, state);
    const copy = emptyNamedCopy(value);
    for (const key in form) {
      if (form[key] !== undefined) {
        copy[key] = form[key];
      }
    }
    return copy;
  }

  /**
   * Filter HTTP headers
   * @param headers - the headers, by name
   * @param depth - their depth in the record
   * @param state - state of the record
   * @returns the headers without the credentials and the query strings
   */
  protected walkHeaders(headers: { [name: string]: any }, depth: number, state: WalkState): any {
    const safe: { [name: string]: any } = {};
    for (const name of Object.keys(headers)) {
      safe[name] = URL_HEADERS.test(name) ? withoutQuery(String(headers[name])).url : headers[name];
    }
    return this.walk(safe, depth, state);
  }

  /**
   * Filter an object
   * @param value - the object
   * @param depth - its depth in the record
   * @param state - state of the record
   * @returns the object to print
   */
  protected walkObject(value: any, depth: number, state: WalkState): any {
    if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
      return `[${value.constructor.name}: ${value.byteLength} bytes]`;
    } else if (value instanceof URL || value instanceof URLSearchParams) {
      return this.redactString(value.toString());
    } else if (value instanceof Date || value instanceof RegExp || ArrayBuffer.isView(value)) {
      return value;
    } else if (value instanceof Promise) {
      return "[Promise]";
    } else if (value instanceof String) {
      return this.redactString(value.valueOf());
    }
    if (!Array.isArray(value) && !isPlain(value)) {
      if (value instanceof Headers) {
        return this.walkHeaders(Object.fromEntries(value.entries()), depth, state);
      }
      const http = this.walkHttp(value, depth, state);
      if (http) {
        return http;
      }
    }
    if (typeof value[INSPECT] === "function") {
      // What the object chose to show: its properties can hold what it hides
      const shown = value[INSPECT](2, { ...inspect.defaultOptions, stylize: String }, inspect);
      if (shown !== value) {
        return this.walk(shown, depth + 1, state);
      }
    }
    if (value instanceof Error) {
      return this.walkError(value, depth, state);
    }
    if (typeof value.toJSON === "function") {
      // What a structured logger prints: read once here, the loggers get the result
      const source = value.toJSON();
      if (source !== value) {
        return typeof source === "object" && source !== null && isPlain(source)
          ? this.walkProperties(value, source, true, depth, state)
          : this.walk(source, depth + 1, state);
      }
    }
    if (Array.isArray(value)) {
      return this.walkArray(value, depth, state);
    } else if (value instanceof Map) {
      return this.walkMap(value, depth, state);
    } else if (value instanceof Set) {
      const items = [...value];
      const safe = this.walkArray(items, depth, state);
      return safe === items ? value : new Set(safe);
    }
    return this.walkProperties(value, value, false, depth, state);
  }

  /**
   * Get the name of the secret an object holds as `{ name: "password", value: "..." }`
   * @param source - the object
   * @param keys - its keys
   * @returns the name, undefined if it is not the one of a secret
   */
  protected getPairName(source: any, keys: (string | symbol)[]): string | undefined {
    if (!keys.includes("value") && !keys.includes("Value")) {
      return undefined;
    }
    for (const key of ["name", "key", "Name", "Key"]) {
      const name = Object.getOwnPropertyDescriptor(source, key)?.value;
      if (typeof name === "string" && this.getKeyKind(name)) {
        return name;
      }
    }
    return undefined;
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
    const keys = getKeys(source);
    const limit = Math.min(keys.length, this.options.maxKeys);
    const values: any[] = new Array(limit);
    const pairName = this.getPairName(source, keys);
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
      const isPair = pairName !== undefined && typeof key === "string" && key.toLowerCase() === "value";
      values[i] = this.walkEntry(isPair ? pairName : key, read, depth, state);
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
    } else if (Object.keys(value).length > limit) {
      // Properties next to the items: a copy does not have them
      copy ??= value.slice();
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
    let json: any;
    const hasJson = typeof (value as any).toJSON === "function";
    if (hasJson) {
      try {
        json = this.walk((value as any).toJSON(), depth + 1, state);
      } catch {
        json = "[REDACTED:error]";
      }
      hidden.toJSON = () => json;
      changed = true;
    }
    // The properties its JSON form leaves out are not printed either
    const fromJson = hasJson && json !== "[REDACTED:error]";
    const source: any = fromJson ? (typeof json === "object" && json !== null ? json : {}) : value;
    const properties = this.walkProperties(value, source, false, depth, state);
    if (!changed && properties === value) {
      return value;
    }
    const copy = Object.create(Object.getPrototypeOf(value));
    if (fromJson && Object.hasOwn(value, "name")) {
      hidden.name = this.walk(value.name, depth + 1, state);
    }
    const safe = properties === value ? source : properties;
    for (const key of getKeys(safe)) {
      if (!fromJson || !["message", "stack", "cause", "name"].includes(key as string)) {
        Object.defineProperty(copy, key, { value: safe[key], enumerable: true, writable: true, configurable: true });
      }
    }
    for (const key in hidden) {
      Object.defineProperty(copy, key, { value: hidden[key], enumerable: false, writable: true, configurable: true });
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
