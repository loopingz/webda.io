import type { Ident } from "@webda/core";
// Generic attempt counting lives in core, shared with the MFA behavior
export { countAttempt, isConditionFailure, uncountAttempt, type ThrottleParameters } from "@webda/core";

/** Send timestamp of an ident: one per kind of request, so one kind never delays the other */
export type SendSlot = "_lastSentAt" | "_lastVerifySentAt" | "_lastRecoverySentAt";

/**
 * Check if a message can be sent based on throttle delay
 * @param ident - ident of the address
 * @param delayMs - minimal delay between two emails
 * @param now - clock
 * @param slot - which send timestamp
 * @returns true when an email may be sent
 */
export function canSend(
  ident: Pick<Ident, SendSlot> | undefined,
  delayMs: number,
  now: number = Date.now(),
  slot: SendSlot = "_lastSentAt"
): boolean {
  return !ident?.[slot] || ident[slot] + delayMs < now;
}
