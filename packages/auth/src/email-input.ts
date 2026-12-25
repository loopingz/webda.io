import { Email, useLog } from "@webda/core";

/**
 * Address to store for an email this service did not validate: asserted by an identity provider or a certificate, or
 * read from v3 data
 *
 * An invalid one is left out, with a warning, so the login or the upgrade goes on. Never use the result as a key:
 * ident keys come from `Ident.normalizeEmail`, whether the address is valid or not.
 * @param value - the email, possibly missing
 * @param where - origin of the email, named by the warning: the value itself is never logged
 * @returns the trimmed lowercase address, undefined when missing or not valid
 */
export function safeEmail(value: unknown, where: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  // An invalid Email stays invalid, whatever its string form reads as
  if (value instanceof Email ? value.valid : Email.isValid(value)) return new Email(value as string | Email).toString();
  useLog("WARN", `Ignoring an invalid email address from ${where}`);
  return undefined;
}
