import { createHash } from "node:crypto";
import {
  attemptDelay,
  isAttemptDelayed,
  isConditionFailure,
  remainingAttempts,
  runAsSystem,
  type ThrottleParameters,
  useCrypto,
  WebdaError
} from "@webda/core";
import { LoginAttempts, type LoginAttemptsEntry } from "./loginattempts.model.js";

/** Where a login attempt comes from */
export interface LoginAttempt {
  /** Normalised email */
  email: string;
  /** Client address, "" when unknown (an IPv6 /64 network is one source) */
  source: string;
  /** Network of the client, the source itself for IPv4 */
  network: string;
  /** The source already logged in to this account */
  known: boolean;
  /** Id of the browser, when it already logged in to this account */
  device?: string;
}

/**
 * Count that refused a login attempt: `pair` is the source on this account, `networkPair` its IPv6 network on this
 * account, `account` all the unknown sources on this account
 */
export type LoginCount = "device" | "source" | "network" | "pair" | "networkPair" | "account";

/** Limits of the attempts on one email */
export interface LoginLimits {
  /** Attempts of one source or browser */
  attempt: ThrottleParameters;
  /** Attempts of all the unknown sources */
  account: ThrottleParameters;
  /** Attempts one network may add to the ones of all the unknown sources */
  networkShare: number;
  /** Records kept */
  slots: number;
}

/** What is counted on an email */
type LoginState = Pick<LoginAttempts, "attempts" | "lastAt" | "entries">;

/** What an attempt is counted under */
interface LoginKeys {
  /** Reference of the record */
  ref: any;
  /** Entry of the source or browser */
  own: string;
  /** Entry of the network, the one of the source for IPv4 */
  network: string;
  /** Entry holding what the email added to the count of the account */
  email: string;
}

/** Record of an email, read before anybody looks for its account */
export interface OpenedLogin {
  /** Record, undefined when nothing is counted */
  record?: LoginAttempts;
  /** The source must wait, whether it already logged in to the account or not */
  delayed: boolean;
}

/** What {@link LoginCounter.count} wrote, to take it back */
interface Counted {
  /** Revision written */
  rev: number;
  /** State before */
  before: LoginState;
  /** The attempt was added to the count of the account */
  account: boolean;
}

/** Shortest time (ms) an attempt is remembered */
const MEMORY = 86400000;

/** Writes tried when other attempts on the same email are written at the same time */
const ROUNDS = 50;

/**
 * Failed logins per email, in the store of {@link LoginAttempts}: every instance of the application counts together
 *
 * An email is counted in the same record and with the same operations whether it has an account or not: no answer, at
 * any count or after any delay, depends on the account. A source that used up its attempts is refused from this record
 * alone ({@link open}). Each attempt that is checked is one conditional write of its record, and a success a second one;
 * a refused attempt is only a read.
 */
export class LoginCounter {
  /** What each attempt wrote */
  protected counted = new WeakMap<LoginAttempt, Counted>();

  /**
   * Create a new LoginCounter
   * @param limits - current limits
   */
  constructor(protected limits: () => LoginLimits) {}

  /**
   * Return how long an attempt is remembered: more than what waiting for it to be forgotten gives back at the longest
   * delay
   * @param limits - limits
   * @returns milliseconds
   */
  protected memory(limits: LoginLimits): number {
    const { failedBeforeDelay, lockout } = limits.account;
    return Math.max(MEMORY, (lockout ?? 900000) * ((failedBeforeDelay ?? 5) + 32));
  }

  /**
   * Return what an attempt is counted under. The digests are keyed: without the keys of the application, neither an
   * address nor another email counted in the same record can be found by computing them
   * @param attempt - where the attempt comes from
   * @returns the record and the ids of its entries
   */
  protected async keys(attempt: LoginAttempt): Promise<LoginKeys> {
    const { email, source, network, device } = attempt;
    const secret = await useCrypto().hmac(`login-attempts\n${email}`);
    const digest = (kind: string, value: string = "") =>
      createHash("sha256").update(`${secret}\n${kind}\n${value}`).digest();
    const id = (kind: string, value?: string) => digest(kind, value).toString("hex").slice(0, 32);
    const own = device ? id("device", device) : id("source", source);
    const slot = digest("slot").readUIntBE(0, 6) % Math.max(1, this.limits().slots);
    return {
      ref: LoginAttempts.ref(`login-${slot}` as any),
      own,
      network: device || network === source ? own : id("network", network),
      email: id("email")
    };
  }

  /**
   * Return what is still counted in a record
   * @param record - stored record
   * @param now - clock
   * @returns a copy without what expired
   */
  protected stateOf(record: LoginAttempts | undefined, now: number): LoginState {
    const memory = this.memory(this.limits());
    const alive = !!record && record.lastAt + memory > now;
    return {
      attempts: alive ? record.attempts : 0,
      lastAt: alive ? record.lastAt : 0,
      entries: (record?.entries ?? [])
        .filter(entry => entry.at + memory > now)
        .map(({ id, count, at, share }) => ({ id, count, at, share }))
    };
  }

  /**
   * Read the record of an email, and tell whether the source used up its own attempts on it
   * @param attempt - where the attempt comes from
   * @returns the record, to give to {@link count} once the account is known
   */
  async open(attempt: LoginAttempt): Promise<OpenedLogin> {
    const { ref, own } = await this.keys(attempt);
    const record: LoginAttempts | undefined = (await runAsSystem(() => ref.getOrNull())) ?? undefined;
    const now = Date.now();
    const entry = this.stateOf(record, now).entries.find(({ id }) => id === own);
    return { record, delayed: !!entry && isAttemptDelayed(entry, this.limits().attempt, now) };
  }

  /**
   * Change the record of an email with one conditional write, tried again when another attempt was written meanwhile
   * @param ref - reference of the record
   * @param change - changes the state it receives; its result is returned, and nothing is written for `write: false`
   * @param opened - record already read
   * @returns the result of the change, undefined when the others never let it write
   */
  protected async update<R extends { write: boolean }>(
    ref: any,
    change: (state: LoginState, now: number, record?: LoginAttempts) => R,
    opened?: OpenedLogin
  ): Promise<(R & { rev: number }) | undefined> {
    return runAsSystem(async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const record: LoginAttempts | undefined =
          opened && round === 0 ? opened.record : ((await ref.getOrNull()) ?? undefined);
        const now = Date.now();
        const state = this.stateOf(record, now);
        const result = change(state, now, record);
        const rev = (record?.rev ?? 0) + 1;
        if (!result.write) {
          return { ...result, rev };
        }
        // One attempt of an unknown source adds three entries at most, and few pass once the account is delayed
        const room = 4 * (this.limits().account.failedBeforeDelay ?? 5) + 64;
        state.entries = state.entries
          .filter(entry => entry.count > 0 || entry.share > 0)
          .sort((a, b) => a.at - b.at)
          .slice(-room);
        const data = { ...state, rev, expiresAt: now + this.memory(this.limits()) };
        try {
          if (record) {
            await ref.patch(data, "rev", record.rev);
          } else {
            await ref.create(data);
          }
          return { ...result, rev };
        } catch (err) {
          // Written, or removed, by another attempt since it was read
          if (!isConditionFailure(err) && !WebdaError.isNotFound(err) && (record || !(await ref.exists()))) {
            throw err;
          }
        }
        await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(50, round)));
      }
      return undefined;
    });
  }

  /**
   * Return an entry of a state, added when missing
   * @param state - state
   * @param id - entry id
   * @returns the entry
   */
  protected entry(state: LoginState, id: string): LoginAttemptsEntry {
    let entry = state.entries.find(e => e.id === id);
    if (!entry) {
      entry = { id, count: 0, at: 0, share: 0 };
      state.entries.push(entry);
    }
    return entry;
  }

  /**
   * Count an attempt before its password is checked, and decide whether it must be refused
   *
   * One network only adds `networkShare` attempts to the count of the account. Then it is left to its own delays while
   * the account is under its limit, and refused once other networks reached it: it never keeps the account delayed.
   * @param attempt - where the attempt comes from
   * @param opened - its record, when it was already read
   * @returns the count that refuses it, undefined when it was counted and goes on
   */
  async count(attempt: LoginAttempt, opened?: OpenedLogin): Promise<LoginCount | undefined> {
    const { source, network, known, device } = attempt;
    const keys = await this.keys(attempt);
    const limits = this.limits();
    const unknown = !known && !device;
    const wide = unknown && !!source && network !== source;
    const result = await this.update(
      keys.ref,
      (state, now) => {
        const before: LoginState = { ...state, entries: state.entries.map(entry => ({ ...entry })) };
        const refuse = (refused: LoginCount) => ({ write: false, refused, before, account: false });
        const own = this.entry(state, keys.own);
        const shared = wide ? this.entry(state, keys.network) : own;
        const onNetwork = { ...limits.attempt, failedBeforeDelay: limits.networkShare };
        if (wide && isAttemptDelayed(shared, onNetwork, now)) return refuse("networkPair");
        if (isAttemptDelayed(own, limits.attempt, now)) return refuse(device ? "device" : "pair");
        let account = false;
        if (unknown) {
          const usedUp = !!network && shared.share >= limits.networkShare;
          const full = state.attempts >= (limits.account.failedBeforeDelay ?? 5);
          if (full && (usedUp || state.lastAt + attemptDelay(state.attempts, limits.account) > now))
            return refuse("account");
          if (!usedUp) {
            account = true;
            state.attempts++;
            state.lastAt = now;
            const added = this.entry(state, keys.email);
            added.share++;
            added.at = now;
            if (network) shared.share++;
          }
        }
        for (const entry of new Set([own, shared])) {
          entry.count = remainingAttempts(entry, entry === own ? limits.attempt : onNetwork, now) + 1;
          entry.at = now;
        }
        return { write: true, refused: undefined, before, account };
      },
      opened
    );
    // The attempts that were written meanwhile are the ones checked
    if (!result) return "account";
    if (!result.refused) this.counted.set(attempt, { rev: result.rev, before: result.before, account: result.account });
    return result.refused;
  }

  /**
   * Take back an attempt that {@link count} let go on
   * @param attempt - the value given to count
   * @param state - state to change
   * @param keys - what it is counted under
   * @param record - stored record
   */
  protected takeBack(attempt: LoginAttempt, state: LoginState, keys: LoginKeys, record?: LoginAttempts): void {
    const counted = this.counted.get(attempt);
    if (!counted) return;
    if (record?.rev === counted.rev) {
      Object.assign(state, counted.before);
      return;
    }
    const unknown = !attempt.known && !attempt.device;
    for (const id of new Set(unknown && attempt.source ? [keys.own, keys.network] : [keys.own])) {
      const entry = this.entry(state, id);
      entry.count = Math.max(0, entry.count - 1);
      if (counted.account && id === keys.network) entry.share = Math.max(0, entry.share - 1);
    }
    if (counted.account) {
      const added = this.entry(state, keys.email);
      added.share = Math.max(0, added.share - 1);
      state.attempts = Math.max(0, state.attempts - 1);
    }
  }

  /**
   * Take back an attempt whose password was not checked in the end (the server was busy)
   * @param attempt - the value given to {@link count}
   */
  async uncount(attempt: LoginAttempt): Promise<void> {
    const keys = await this.keys(attempt);
    await this.update(keys.ref, (state, _now, record) => {
      this.takeBack(attempt, state, keys, record);
      return { write: true };
    });
  }

  /**
   * Forget the failures of who proved to be the owner: the ones of this source or browser and, unless it was already
   * known, the ones of its network and of the account
   * @param attempt - where the proof comes from
   */
  async clear(attempt: LoginAttempt): Promise<void> {
    const keys = await this.keys(attempt);
    await this.update(keys.ref, (state, _now, record) => {
      this.takeBack(attempt, state, keys, record);
      this.entry(state, keys.own).count = 0;
      if (!attempt.known && !attempt.device) {
        this.entry(state, keys.network).share = 0;
        // Only what was added on this email: a login on another one of the record gives nothing back
        const added = this.entry(state, keys.email);
        state.attempts = Math.max(0, state.attempts - added.share);
        added.share = 0;
      }
      return { write: !!record };
    });
  }

  /**
   * Remove the records without a recent attempt
   */
  async sweep(): Promise<void> {
    await runAsSystem(async () => {
      for await (const { uuid, rev } of LoginAttempts.iterate("expiresAt < ?", [Date.now()])) {
        try {
          await LoginAttempts.getRepository().delete(uuid as any, "rev" as any, rev as any);
        } catch (err) {
          // Counted again since, or removed by another instance
          if (!isConditionFailure(err) && !WebdaError.isNotFound(err)) throw err;
        }
      }
    });
  }
}
