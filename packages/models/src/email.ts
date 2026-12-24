import { registerSerializer } from "@webda/serialize";

/**
 * How a mail provider reads the local part of the addresses of its domains
 */
export interface EmailProviderRule {
  /** Domains the rule applies to */
  domains: string[];
  /** Characters the provider ignores in the local part */
  ignore: string;
  /** Domain the listed ones are rewritten to in the canonical form */
  canonicalDomain?: string;
}

/**
 * The value is not an e-mail address
 *
 * It answers a request with a 400 (`getResponseCode()`). The message repeats at most the first 80 characters of the
 * input.
 */
export class InvalidEmail extends Error {
  /** Error code, as a Webda `CodeError` */
  readonly code = "INVALID_EMAIL";

  /**
   * Create the error of a refused value
   * @param value - the refused value
   */
  constructor(value: unknown) {
    super(`Invalid e-mail address: ${typeof value === "string" ? value.slice(0, 80) : `(${typeof value})`}`);
    this.name = "InvalidEmail";
  }

  /**
   * Return the error code, as a Webda `CodeError`
   * @returns the error code
   */
  getCode(): string {
    return this.code;
  }

  /**
   * HTTP status of a request failing on it
   * @returns 400
   */
  getResponseCode(): number {
    return 400;
  }
}

/** Rules of the providers, by domain */
const providers = new Map<string, { ignore: string; canonicalDomain?: string }>();
/** Number of `Email.lenient` scopes currently running */
let lenientDepth = 0;

/** Characters of a local part: RFC 5322 atoms and dots, without the quoted forms */
const LOCAL_PART = /^[a-z0-9!#$%&'*+\-/=?^_`{|}~.]{1,64}$/;
/** A domain label */
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Canonical form of a valid address: tag removed, then the rule of the provider applied
 * @param local - lowercase local part
 * @param domain - lowercase domain
 * @returns the canonical address, or undefined when what is left of the local part is not a valid one
 */
function canonicalForm(local: string, domain: string): string | undefined {
  const rule = providers.get(domain);
  let name = local.split("+", 1)[0];
  for (const character of rule?.ignore ?? "") {
    name = name.replaceAll(character, "");
  }
  return isLocalPart(name) ? `${name}@${rule?.canonicalDomain ?? domain}` : undefined;
}

/**
 * Whether a lowercase string is an accepted local part
 * @param local - string to test
 * @returns false when empty, too long, with a refused character or a misplaced dot
 */
function isLocalPart(local: string): boolean {
  return LOCAL_PART.test(local) && !local.startsWith(".") && !local.endsWith(".") && !local.includes("..");
}

/**
 * String form of a refused value
 * @param value - any value
 * @returns `String(value)`, or an empty string when the value has no string form
 */
function asString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "";
  }
}

/**
 * Validate and normalise an address
 * @param value - the input
 * @returns the lowercase address and its parts, or undefined when the input is not an address
 */
function parse(value: unknown): { address: string; local: string; domain: string } | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  // Printable ASCII only, checked before lowercasing: some other characters lowercase to ASCII ones
  if (trimmed.length > 254 || !/^[\x21-\x7e]+$/.test(trimmed)) return undefined;
  const address = trimmed.toLowerCase();
  const [local, domain, ...rest] = address.split("@");
  if (domain === undefined || rest.length) return undefined;
  if (!isLocalPart(local)) return undefined;
  const labels = domain.split(".");
  if (domain.length > 253 || labels.length < 2 || !labels.every(label => LABEL.test(label))) return undefined;
  if (/^[0-9]+$/.test(labels[labels.length - 1]) || !canonicalForm(local, domain)) return undefined;
  return { address, local, domain };
}

/** Classes whose instances are stored as their string */
const storedAsString = new Set<Function>();

/**
 * Register a class of addresses so its instances are stored as their plain string wherever they are held: attribute,
 * array or nested object
 *
 * Serializers are looked up by the exact class, so a subclass is registered when first instantiated.
 * @param clazz - `Email` or a subclass
 */
function storeAsString(clazz: Function): void {
  if (storedAsString.has(clazz)) return;
  storedAsString.add(clazz);
  registerSerializer(
    `@webda/models/value/Email${storedAsString.size > 1 ? `/${clazz.name}` : ""}`,
    {
      constructorType: clazz as any,
      scalar: true,
      serializer: (email: any) => ({ value: email.toJSON() }),
      // Never called: no metadata is written. An `Email` attribute is rebuilt by its accessor
      deserializer: (value: any) => value
    },
    true
  );
}

/**
 * An e-mail address
 *
 * @type string
 * @format email
 * @maxLength 254
 * @sanitize none
 */
export class Email {
  /** False only for an instance created inside `Email.lenient` from a value that is not an address */
  readonly valid: boolean;
  /** Lowercase address, or the string form of the original input when not valid */
  #address: string;
  /** Original input when not valid, to be stored back unchanged */
  #original: unknown;
  /** Local part, empty when not valid */
  #local: string;
  /** Domain, empty when not valid */
  #domain: string;

  /**
   * Create an e-mail address
   *
   * An instance is immutable. It is stored and sent as the trimmed, lowercased address, tag kept; it is compared by
   * its canonical form, which depends on the provider of its domain. Client input reaches it as sent (`@sanitize
   * none` on the class): HTML sanitization would escape the `&` of a local part.
   *
   * @WebdaAutoSetter
   * @param value - the address, or an existing Email
   * @throws InvalidEmail when the value is not an address, except inside `Email.lenient`
   */
  constructor(value: string | Email) {
    const input = value instanceof Email ? value.toString() : value;
    // An invalid instance stays invalid, whatever its string form reads as
    const parsed = value instanceof Email && !value.valid ? undefined : parse(input);
    if (!parsed && !lenientDepth) throw new InvalidEmail(input);
    this.valid = parsed !== undefined;
    this.#address = parsed?.address ?? asString(input);
    this.#original = parsed ? undefined : value instanceof Email ? value.toJSON() : value;
    this.#local = parsed?.local ?? "";
    this.#domain = parsed?.domain ?? "";
    storeAsString(new.target);
  }

  /**
   * Declares the types an `Email` attribute accepts, for `Settable<T>`: an Email never changes
   * @param _value - ignored
   * @throws Error always
   */
  set(_value: string | Email): void {
    throw new Error("Email is immutable");
  }

  /**
   * The address
   * @returns the lowercase address, or the string form of the original input when not valid
   */
  toString(): string {
    return this.#address;
  }

  /**
   * The value stored and sent
   * @returns the lowercase address; when not valid, the original input unchanged, which may not be a string
   */
  toJSON(): string {
    return this.valid ? this.#address : (this.#original as string);
  }

  /**
   * The form two addresses of the same mailbox share
   * @returns the canonical address; when not valid, the trimmed lowercased input
   */
  get canonical(): string {
    return this.valid ? canonicalForm(this.#local, this.#domain)! : this.#address.trim().toLowerCase();
  }

  /**
   * Part before the `@`, tag included
   * @returns the local part, empty when not valid
   */
  get local(): string {
    return this.#local;
  }

  /**
   * Part after the `@`
   * @returns the domain, empty when not valid
   */
  get domain(): string {
    return this.#domain;
  }

  /**
   * Whether both addresses reach the same mailbox
   * @param other - address to compare with
   * @returns false when either side is missing or invalid
   */
  equals(other: string | Email | undefined | null): boolean {
    return Email.equals(this, other);
  }

  /**
   * Whether a value is an address
   * @param value - value to test
   * @returns true for a string the constructor accepts
   */
  static isValid(value: unknown): value is string {
    return parse(value) !== undefined;
  }

  /**
   * Canonical form of an address
   * @param value - the address
   * @returns the canonical address
   * @throws InvalidEmail when the value is not an address
   */
  static canonical(value: string | Email): string {
    const parsed = Email.#read(value);
    if (!parsed) throw new InvalidEmail(value instanceof Email ? value.toString() : value);
    return canonicalForm(parsed.local, parsed.domain)!;
  }

  /**
   * Whether two values are addresses of the same mailbox
   * @param a - first address
   * @param b - second address
   * @returns false when either side is missing or invalid
   */
  static equals(a: string | Email | undefined | null, b: string | Email | undefined | null): boolean {
    const first = Email.#read(a);
    const second = Email.#read(b);
    if (!first || !second) return false;
    return canonicalForm(first.local, first.domain) === canonicalForm(second.local, second.domain);
  }

  /**
   * Parts of a string or an Email
   * @param value - the address
   * @returns undefined when it is not an address, or an Email that is not valid
   */
  static #read(value: unknown): ReturnType<typeof parse> {
    if (value instanceof Email) {
      return value.valid ? parse(value.#address) : undefined;
    }
    return parse(value);
  }

  /**
   * Set the rule of a provider, replacing the rule of each listed domain
   *
   * Register rules at start-up: changing them later changes the canonical form of addresses already used as
   * identifiers.
   * @param rule - the rule
   */
  static registerProvider(rule: EmailProviderRule): void {
    for (const domain of rule.domains) {
      providers.set(domain.toLowerCase(), {
        ignore: rule.ignore,
        canonicalDomain: rule.canonicalDomain?.toLowerCase()
      });
    }
  }

  /**
   * Run a synchronous function in which the constructor accepts any value, marking the refused ones as not `valid`
   *
   * Used to load records written before the attribute was validated.
   * @param fn - synchronous function: the scope ends when it returns
   * @returns the result of the function
   */
  static lenient<T>(fn: () => T): T {
    lenientDepth++;
    try {
      return fn();
    } finally {
      lenientDepth--;
    }
  }
}

storeAsString(Email);

Email.registerProvider({ domains: ["gmail.com", "googlemail.com"], ignore: ".", canonicalDomain: "gmail.com" });
Email.registerProvider({ domains: ["proton.me", "protonmail.com", "protonmail.ch", "pm.me"], ignore: "._" });
