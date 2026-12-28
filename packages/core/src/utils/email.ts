import { domainToASCII } from "node:url";
import * as WebdaError from "../errors/errors.js";

/** Raised when a value is not exactly one email address (400 INVALID_EMAIL) */
export class InvalidEmail extends WebdaError.HttpError {
  /**
   * Create a new InvalidEmail instance
   * @param message - error message
   */
  constructor(message: string = "Invalid email address") {
    super(message, 400);
  }
}

/** One validated email address */
export interface EmailAddress {
  /** Normalised address: lower-case local part, "@", lower-case ASCII (IDNA) domain */
  address: string;
  /** Lower-case local part */
  local: string;
  /** Lower-case ASCII (IDNA) domain */
  domain: string;
}

/** One validated mailbox: an address with an optional display name */
export interface Mailbox {
  /** Display name, without quotes */
  name?: string;
  /** Normalised address */
  address: string;
}

/** A recipient or sender given to a mailer: one address, with or without a display name */
export type MailAddress = string | { name?: string; address: string };

// Letters, marks and digits of any script (RFC 6531); other non-ASCII characters include look-alikes of separators
const ATEXT = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~\\p{L}\\p{M}\\p{N}-]+";
const LOCAL_PART = new RegExp(`^${ATEXT}(?:\\.${ATEXT})*$`, "u");
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const DOMAIN = new RegExp(`^(?:${LABEL}\\.)*${LABEL}$`);
// C0 and C1 controls, DEL, and the Unicode line and paragraph separators
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const MAX_ADDRESS = 254;
const MAX_LOCAL = 64;
const MAX_DOMAIN = 253;
const MAX_NAME = 256;

/**
 * Parse a value that must be exactly one email address (`local@domain`)
 *
 * Surrounding whitespace is ignored. Anything else than a single dot-atom local part and a host name is refused:
 * display names, comments, quoted local parts, address literals, lists, whitespace, control characters and angle
 * brackets. The local part may hold letters and digits of any script (`jösé@example.com`), but no encoded word
 * (`=?utf-8?...`), which some mail systems decode. The domain is lower-cased and converted to its ASCII (IDNA) form, so two spellings of the same
 * domain compare equal.
 * @param value - the value to parse
 * @returns the address, undefined when the value is not exactly one address
 */
export function parseEmailAddress(value: unknown): EmailAddress | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const input = value.trim();
  const at = input.indexOf("@");
  if (input.length > MAX_ADDRESS || at <= 0 || at !== input.lastIndexOf("@")) {
    return undefined;
  }
  const local = input.substring(0, at).normalize("NFC");
  let domain = input.substring(at + 1).toLowerCase();
  if (Buffer.byteLength(local) > MAX_LOCAL || local.includes("=?") || !LOCAL_PART.test(local)) {
    return undefined;
  }
  // An ASCII host is checked as written: the URL host parser would also rewrite numeric forms
  if (/[^\u0000-\u007f]/.test(domain)) {
    domain = domainToASCII(domain);
  }
  if (
    domain.length > MAX_DOMAIN ||
    !DOMAIN.test(domain) ||
    /^\d+$/.test(domain.substring(domain.lastIndexOf(".") + 1))
  ) {
    return undefined;
  }
  const normalized = local.toLowerCase();
  return { address: `${normalized}@${domain}`, local: normalized, domain };
}

/**
 * Normalise a value that must be exactly one email address
 * @param value - the value to normalise
 * @returns the normalised address
 * @throws InvalidEmail when the value is not exactly one address
 */
export function normalizeEmailAddress(value: unknown): string {
  const parsed = parseEmailAddress(value);
  if (!parsed) {
    throw new InvalidEmail();
  }
  return parsed.address;
}

/**
 * Parse one mailbox: `local@domain`, `Name <local@domain>`, `"Name" <local@domain>` or `{ name, address }`
 *
 * A string is never read as a list: several recipients are given as an array of mailboxes.
 * @param value - the value to parse
 * @returns the mailbox, undefined when the value is not exactly one mailbox or its name holds a control character
 */
export function parseMailbox(value: unknown): Mailbox | undefined {
  let name: unknown;
  let address: unknown = value;
  if (typeof value === "string") {
    const input = value.trim();
    const open = input.lastIndexOf("<");
    if (open >= 0 && input.endsWith(">")) {
      address = input.substring(open + 1, input.length - 1);
      name = input.substring(0, open).trim();
      if (/^".*"$/s.test(<string>name)) {
        name = (<string>name).substring(1, (<string>name).length - 1).replace(/\\(.)/gs, "$1");
      }
    }
  } else if (value && typeof value === "object") {
    ({ name, address } = <any>value);
  }
  const parsed = parseEmailAddress(address);
  if (!parsed) {
    return undefined;
  }
  if (name === undefined || name === null || name === "") {
    return { address: parsed.address };
  }
  if (typeof name !== "string" || name.length > MAX_NAME || CONTROL.test(name) || /[<>]/.test(name)) {
    return undefined;
  }
  return { name, address: parsed.address };
}

/**
 * Normalise the value of an address field of an email (`to`, `cc`, `from`...) into mailboxes
 * @param value - one mailbox or an array of mailboxes
 * @param field - name of the field, for the error message
 * @returns the mailboxes
 * @throws InvalidEmail when an entry is not exactly one mailbox
 */
export function normalizeMailboxes(value: MailAddress | MailAddress[], field: string): Mailbox[] {
  return (Array.isArray(value) ? value : [value]).map(entry => {
    const mailbox = parseMailbox(entry);
    if (!mailbox) {
      throw new InvalidEmail(`Invalid email address in '${field}': each entry must be exactly one address`);
    }
    return mailbox;
  });
}

/**
 * Make a value safe for a single-line mail header such as the subject
 * @param value - the header value
 * @returns the value with each run of control characters and line separators replaced by one space
 */
export function sanitizeMailHeader(value: string): string {
  return `${value}`.replace(CONTROLS, " ").trim();
}
