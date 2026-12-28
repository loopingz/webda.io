import { createHash } from "node:crypto";
import type { Ident, IdentThrottle } from "@webda/core";
// Generic attempt counting lives in core, shared with the MFA behavior
export { countAttempt, isConditionFailure, uncountAttempt, type ThrottleParameters } from "@webda/core";

/** Login failure state of an ident: its top-level `_loginAttempts` / `_lastLoginAttemptAt` attributes */
export type LoginAttempts = Pick<Ident, "_loginAttempts" | "_lastLoginAttemptAt">;

/**
 * Check if an ident is locked due to too many failed logins
 * @param s - login failure state (an ident)
 * @param failedBefore - failures before locking
 * @param lockoutMs - lock duration after the last attempt
 * @param now - clock
 * @returns true while locked
 */
export function isLocked(s: LoginAttempts, failedBefore: number, lockoutMs: number, now: number = Date.now()): boolean {
  return !!s && (s._loginAttempts ?? 0) >= failedBefore && (s._lastLoginAttemptAt ?? 0) + lockoutMs > now;
}

/**
 * Record a failure in the login failure state
 * @param s - login failure state
 * @param now - clock
 * @returns state with one more failure
 */
export function recordFailure(s: LoginAttempts, now: number = Date.now()): LoginAttempts {
  return { _loginAttempts: (s?._loginAttempts ?? 0) + 1, _lastLoginAttemptAt: now };
}

/**
 * Clear all login failures
 * @returns state with failures cleared
 */
export function resetFailures(): LoginAttempts {
  return { _loginAttempts: 0, _lastLoginAttemptAt: undefined };
}

/** Send timestamp of an ident throttle: one per kind of request, so one kind never delays the other */
export type SendSlot = keyof IdentThrottle;

/**
 * Check if a message can be sent based on throttle delay
 * @param t - throttle state
 * @param delayMs - minimal delay between two emails
 * @param now - clock
 * @param slot - which send timestamp
 * @returns true when an email may be sent
 */
export function canSend(
  t: IdentThrottle | undefined,
  delayMs: number,
  now: number = Date.now(),
  slot: SendSlot = "lastSentAt"
): boolean {
  return !t?.[slot] || t[slot] + delayMs < now;
}

/**
 * Mark that a message was sent
 * @param t - throttle state
 * @param now - clock
 * @param slot - which send timestamp
 * @returns state with the send timestamp set
 */
export function markSent(
  t: IdentThrottle | undefined,
  now: number = Date.now(),
  slot: SendSlot = "lastSentAt"
): IdentThrottle {
  return { ...(t ?? {}), [slot]: now };
}

/**
 * Attempt counters of emails without account, kept in memory with the interface `countAttempt` expects of a model
 * reference: an unknown email is counted, delayed and answered like an ident. The least recently created records are
 * dropped past `capacity`.
 */
export class PhantomAttempts {
  /** Counters by digest of the email: its length does not matter */
  protected records = new Map<string, Record<string, number>>();

  /**
   * Create a new PhantomAttempts
   * @param capacity - emails kept
   */
  constructor(protected capacity: number = 10000) {}

  /**
   * Return the counters of an email, created when missing
   * @param email - normalised email
   * @returns the counters of an email, created when missing
   */
  protected record(email: string): Record<string, number> {
    const id = createHash("sha256").update(email).digest("base64url");
    let record = this.records.get(id);
    if (!record) {
      if (this.records.size >= this.capacity) {
        this.records.delete(this.records.keys().next().value as string);
      }
      record = {};
      this.records.set(id, record);
    }
    return record;
  }

  /**
   * Return the counters of an email as a model reference
   * @param email - normalised email
   * @returns get, incrementAttribute, setAttribute and conditional patch on these counters
   */
  ref(email: string): any {
    return {
      get: async () => ({ ...this.record(email) }),
      incrementAttribute: async (attribute: string, value: number = 1) => {
        const record = this.record(email);
        record[attribute] = (record[attribute] ?? 0) + value;
        return { [attribute]: record[attribute] };
      },
      setAttribute: async (attribute: string, value: number) => {
        this.record(email)[attribute] = value;
      },
      patch: async (data: Record<string, number>, field: string, expected: number) => {
        const record = this.record(email);
        if ((record[field] ?? 0) !== expected) {
          throw new Error(`Condition failed: ${field} !== ${expected}`);
        }
        Object.assign(record, data);
      }
    };
  }
}

/**
 * What each network added to the failed logins of each account, in memory: bounds the part of one network in a count
 * that delays everybody. The least recently used entries are dropped past `capacity`.
 */
export class NetworkShares {
  /** Attempts added, by digest of the network and account */
  protected entries = new Map<string, number>();

  /**
   * Create a new NetworkShares
   * @param capacity - entries kept
   */
  constructor(protected capacity: number = 10000) {}

  /**
   * Return what a key added, and keep it among the last used
   * @param key - network and account
   * @returns the number of attempts
   */
  get(key: string): number {
    const id = createHash("sha256").update(key).digest("base64url");
    const count = this.entries.get(id) ?? 0;
    if (count) {
      this.entries.delete(id);
      this.entries.set(id, count);
    }
    return count;
  }

  /**
   * Change what a key added
   * @param key - network and account
   * @param value - attempts added, negative to take them back
   */
  add(key: string, value: number): void {
    const count = this.get(key) + value;
    const id = createHash("sha256").update(key).digest("base64url");
    if (count <= 0) {
      this.entries.delete(id);
      return;
    }
    if (!this.entries.has(id) && this.entries.size >= this.capacity) {
      this.entries.delete(this.entries.keys().next().value as string);
    }
    this.entries.set(id, count);
  }
}
