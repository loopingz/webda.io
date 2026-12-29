import { CacheStorage } from "@webda/cache";
import { MemoryStore, Store, WebdaError, isConditionFailure, normalizeIp } from "@webda/core";
import type { IWebContext, OperationContext, OperationDefinition, ReadOnly } from "@webda/core";
import { useLog } from "@webda/workout";
import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import { Fail2BanCounter } from "./fail2bancounter.model.js";
import { Fail2BanEntry } from "./fail2banentry.model.js";

/**
 * Scope for tracking abuse keys
 * - `"ip"`: track by client IP address
 * - `"user"`: track by authenticated user ID
 * - `"ip+user"`: track by combined IP + user ID
 * - `"custom"`: track by custom key extractor or analyzer-provided key
 */
export type Fail2BanScope = "ip" | "user" | "ip+user" | "custom";

/**
 * Action taken when a rule threshold is exceeded
 * - `"ban"`: reject subsequent requests with 429 Too Many Requests
 * - `"captcha"`: require a valid CAPTCHA token to proceed (and optionally unban on success)
 */
export type Fail2BanAction = "ban" | "captcha";

/**
 * Matching criteria for a {@link Fail2BanRule}
 */
export interface Fail2BanRuleMatch {
  /** HTTP methods to match (e.g. `["POST", "PUT"]`). Matches all methods when omitted */
  methods?: string[];
  /** Regular expressions matched against the request path (without query string) */
  paths?: string[];
  /** Regular expressions matched against the operation ID (e.g. `["^Auth\\.", "User\\.Login"]`) */
  operations?: string[];
  /** HTTP status codes to count as strikes (e.g. `[401, 403, 404]`) */
  statusCodes?: number[];
  /** Error codes to count as strikes on operation failures */
  errorCodes?: string[];
  /** Count every matching request/operation regardless of status code (useful for rate limiting) */
  countAllRequests?: boolean;
  /**
   * Count the authentication failures reported to the service, whatever the transport, path or operation: the
   * events of `authenticationFailureEvents` and the calls of `reportAuthenticationFailure`. The other criteria
   * narrow it; `statusCodes`, `errorCodes` and `countAllRequests` do not apply
   */
  authenticationFailure?: boolean;
}

/**
 * Rule defining how abuse is detected and penalized
 */
export interface Fail2BanRule {
  /** Unique rule identifier (e.g. `"auth-bruteforce"`, `"404-scan"`) */
  id: string;
  /** Key scope (`"ip"`, `"user"`, `"ip+user"`, or `"custom"`) */
  scope: Fail2BanScope;
  /** Request/response matching criteria */
  match: Fail2BanRuleMatch;
  /** Maximum accumulated weight within `windowMs` before triggering the action */
  maxAttempts: number;
  /** Sliding/rolling window duration in milliseconds */
  windowMs: number;
  /** Ban duration in milliseconds (`0` = permanent until manually unbanned) */
  banDurationMs: number;
  /** Action to take when threshold is reached (default `"ban"`) */
  action?: Fail2BanAction;
  /** Strike weight added per matching event (default `1`) */
  weight?: number;
}

/**
 * Active ban record stored for a key
 */
export interface BanRecord {
  /** Penalized key (e.g. `"ip:203.0.113.5"`, `"user:alice"`) */
  key: string;
  /** Rule ID or custom reason that triggered the ban */
  reason: string;
  /** Action required (`"ban"` or `"captcha"`) */
  action: Fail2BanAction;
  /** Timestamp (epoch ms) when the ban was created */
  bannedAt: number;
  /** Timestamp (epoch ms) when the ban expires, or `undefined` if permanent */
  expiresAt?: number;
  /** Total strikes recorded when banned */
  strikes: number;
}

/**
 * Signal emitted by a custom {@link AbuseAnalyzer}
 */
export interface AbuseSignal {
  /** Explicit tracking key (overrides `scope` when provided) */
  key?: string;
  /** Scope used to derive the key when `key` is omitted (default `"ip"`) */
  scope?: Fail2BanScope;
  /** Strike weight to add (default `1`) */
  weight?: number;
  /** Reason/rule identifier */
  reason: string;
  /** Window duration in ms for this signal (default `60000`) */
  windowMs?: number;
  /** Max attempts before banning (default `10`; set `1` for immediate ban) */
  maxAttempts?: number;
  /** Ban duration in ms (default `900000`; `0` = permanent) */
  banDurationMs?: number;
  /** Action to take when threshold is exceeded (default `"ban"`) */
  action?: Fail2BanAction;
}

/**
 * Phase in which an {@link AbuseAnalyzer} is invoked
 */
export type AbuseAnalyzerPhase =
  "operation" | "operationSuccess" | "operationFailure" | "result" | "authenticationFailure";

/**
 * Additional metadata passed to {@link AbuseAnalyzer}
 */
export interface AbuseAnalyzerMeta {
  /** Operation identifier when invoked at the operation level */
  operationId?: string;
  /** Operation definition when invoked at the operation level */
  operation?: OperationDefinition;
  /** Error thrown when `phase === "operationFailure"` */
  error?: Error;
  /** Operation input payload when `phase === "operation"` */
  input?: unknown;
}

/**
 * Custom abuse analyzer callback invoked on HTTP requests/results and/or operations regardless of entry media
 */
export type AbuseAnalyzer = (
  context: OperationContext | IWebContext,
  phase: AbuseAnalyzerPhase,
  meta?: AbuseAnalyzerMeta
) => Promise<AbuseSignal | AbuseSignal[] | undefined> | AbuseSignal | AbuseSignal[] | undefined;

/**
 * Custom key extractor callback for a given scope
 */
export type KeyExtractor = (context: OperationContext | IWebContext) => string | undefined;

/**
 * Storage backend interface for Fail2Ban counters and active bans
 */
export interface Fail2BanStorage {
  /**
   * Increment a strike counter within a time window and return the updated count, atomically
   * @param key - counter key
   * @param weight - amount to add: `0` reads the counter, a negative one gives strikes back
   * @param windowMs - window duration in milliseconds
   * @param local - the counter is written by requests that did not fail: a shared storage may count them per process,
   * to write nothing for a normal request
   * @returns updated strike count in the current window
   */
  increment(key: string, weight: number, windowMs: number, local?: boolean): Promise<number>;

  /**
   * Reset/delete a strike counter
   * @param key - counter key
   * @param local - the value given to `increment`
   */
  resetCounter(key: string, local?: boolean): Promise<void>;

  /**
   * Store a ban record
   * @param record - ban record to persist
   */
  setBan(record: BanRecord): Promise<void>;

  /**
   * Retrieve an active ban record for a key (or `undefined` if not banned or expired)
   * @param key - tracking key
   * @returns active ban record or undefined
   */
  getBan(key: string): Promise<BanRecord | undefined>;

  /**
   * Remove a ban record
   * @param key - tracking key
   */
  removeBan(key: string): Promise<void>;

  /**
   * List all currently active (non-expired) ban records
   * @returns array of active ban records
   */
  listBans(): Promise<BanRecord[]>;

  /**
   * Whether the bans are only visible to this process: the commands then refuse to act, as they would change nothing
   * for the running server. A storage without this method is a shared one
   * @returns true when another process does not see the bans
   */
  isProcessLocal?(): boolean;
}

/**
 * Default {@link Fail2BanStorage} implementation, in memory
 *
 * It never holds more than `maxEntries` counters and `maxEntries` bans: expired ones are removed on a regular sweep,
 * and when a new key does not fit, the counter written the longest ago, or the ban that expires first, is dropped. A
 * permanent ban is dropped only when there is no other
 */
export class CacheFail2BanStorage implements Fail2BanStorage {
  /** Rolling strike counters, least recently written first */
  protected readonly counters: CacheStorage;
  /** Active bans, least recently written first */
  protected readonly bans: CacheStorage;
  /** Time of the next removal of the expired entries */
  protected nextSweep = 0;

  /**
   * Create an in-memory Fail2Ban storage
   * @param maxEntries - maximum number of counters, and of bans, kept in memory (default 50000)
   * @param sweepIntervalMs - delay between two removals of the expired entries (default one minute)
   */
  constructor(
    protected readonly maxEntries: number = 50_000,
    protected readonly sweepIntervalMs: number = 60_000
  ) {
    this.counters = new CacheStorage({ maxSize: maxEntries });
    this.bans = new CacheStorage({ maxSize: maxEntries });
  }

  /**
   * Current time, overridable
   * @returns epoch milliseconds
   */
  protected now(): number {
    return Date.now();
  }

  /**
   * Remove the expired counters and bans, at most once per `sweepIntervalMs`
   * @param now - current time
   */
  protected sweep(now: number): void {
    if (now < this.nextSweep) {
      return;
    }
    this.nextSweep = now + this.sweepIntervalMs;
    for (const [key, entry] of this.counters.entries()) {
      if (now >= entry.value.resetAt) {
        this.counters.delete(key);
      }
    }
    for (const [key, entry] of this.bans.entries()) {
      if (entry.value.expiresAt !== undefined && now >= entry.value.expiresAt) {
        this.bans.delete(key);
      }
    }
  }

  /**
   * Write an entry as the most recent one, dropping others over the limit
   * @param map - counters or bans
   * @param key - entry key
   * @param value - entry value
   * @param now - current time
   */
  protected write(map: CacheStorage, key: string, value: unknown, now: number): void {
    map.delete(key);
    while (map.size >= Math.max(1, this.maxEntries)) {
      map.delete(map === this.bans ? this.firstToExpire() : map.keys().next().value!);
    }
    map.set(key, { value, timestamp: now });
  }

  /**
   * Ban to drop when another one does not fit
   * @returns the key of the ban that expires first, or of the oldest one when all are permanent
   */
  protected firstToExpire(): string {
    let first: string | undefined;
    let expiresAt = Infinity;
    for (const [key, entry] of this.bans.entries()) {
      const expiration = entry.value.expiresAt ?? Infinity;
      if (first === undefined || expiration < expiresAt) {
        first = key;
        expiresAt = expiration;
      }
    }
    return first!;
  }

  /** @override */
  isProcessLocal(): boolean {
    return true;
  }

  /** @override */
  async increment(key: string, weight: number, windowMs: number): Promise<number> {
    const now = this.now();
    this.sweep(now);
    const existing = this.counters.get(key)?.value as { count: number; resetAt: number } | undefined;
    const next =
      !existing || now >= existing.resetAt
        ? { count: weight, resetAt: now + windowMs }
        : { count: existing.count + weight, resetAt: existing.resetAt };
    this.write(this.counters, key, next, now);
    return next.count;
  }

  /** @override */
  async resetCounter(key: string): Promise<void> {
    this.counters.delete(key);
  }

  /** @override */
  async setBan(record: BanRecord): Promise<void> {
    const now = this.now();
    this.sweep(now);
    this.write(this.bans, record.key, record, now);
  }

  /** @override */
  async getBan(key: string): Promise<BanRecord | undefined> {
    const entry = this.bans.get(key);
    if (!entry) {
      return undefined;
    }
    const record = entry.value as BanRecord;
    if (record.expiresAt !== undefined && this.now() >= record.expiresAt) {
      this.bans.delete(key);
      return undefined;
    }
    return record;
  }

  /** @override */
  async removeBan(key: string): Promise<void> {
    this.bans.delete(key);
  }

  /** @override */
  async listBans(): Promise<BanRecord[]> {
    const now = this.now();
    const active: BanRecord[] = [];
    for (const [key, entry] of this.bans.entries()) {
      const record = entry.value as BanRecord;
      if (record.expiresAt !== undefined && now >= record.expiresAt) {
        this.bans.delete(key);
        continue;
      }
      active.push(record);
    }
    return active;
  }
}

/**
 * Writes tried for a ban that other calls create or lift at the same time. After the last one a lifted ban stays lifted
 */
const SET_BAN_ATTEMPTS = 5;

/**
 * Times a strike is added again when the counter is created, renewed or reset at the same time
 */
const COUNT_ATTEMPTS = 10;

/**
 * {@link Fail2BanStorage} keeping the bans in the store of {@link Fail2BanEntry} and the strikes in the one of
 * {@link Fail2BanCounter}, shared by the instances and the commands
 *
 * There are `maxEntries` counters at most in the store. The strikes are counted in memory for the rules that count
 * requests that did not fail, for a key whose slot is taken by another one, and while the store does not answer
 */
export class StoreFail2BanStorage extends CacheFail2BanStorage {
  /** Time of the next removal of the expired bans */
  protected nextRemoval = 0;

  /** @override */
  isProcessLocal(): boolean {
    return Store.storeOf(Fail2BanEntry as any) instanceof MemoryStore;
  }

  /**
   * Whether the strikes are only counted in this process, when the bans may be shared
   * @returns true when `Webda/Fail2BanCounter` is in a store in memory
   */
  countsAlone(): boolean {
    return Store.storeOf(Fail2BanCounter as any) instanceof MemoryStore;
  }

  /**
   * Record of a counter: the same on every instance
   * @param owner - digest of the counter key
   * @returns reference of its slot
   */
  protected counterRef(owner: string): any {
    const slot = parseInt(owner.slice(0, 12), 16) % Math.max(1, this.maxEntries);
    return Fail2BanCounter.ref(`strikes-${slot}` as any);
  }

  /** @override */
  async increment(key: string, weight: number, windowMs: number, local: boolean = false): Promise<number> {
    if (!local) {
      try {
        const strikes = await this.incrementShared(await Fail2BanCounter.ownerOf(key), weight, windowMs);
        if (strikes !== undefined) {
          return strikes;
        }
      } catch (err) {
        useLog("WARN", "Fail2Ban cannot count in the store, this instance counts alone", err);
      }
    }
    return super.increment(key, weight, windowMs);
  }

  /**
   * Add strikes to a counter of the store
   * @param owner - digest of the counter key
   * @param weight - amount to add, `0` only reads
   * @param windowMs - window duration in milliseconds
   * @returns the strikes in the current window, undefined when another counter has the slot
   */
  protected async incrementShared(owner: string, weight: number, windowMs: number): Promise<number | undefined> {
    const ref = this.counterRef(owner);
    for (let attempt = 0; attempt < COUNT_ATTEMPTS; attempt++) {
      const counter: Fail2BanCounter | null | undefined = await ref.getOrNull();
      const now = this.now();
      const alive = !!counter && counter.expiresAt > now;
      if (alive && counter.owner !== owner) {
        return undefined;
      }
      if (weight === 0 || (!alive && weight < 0)) {
        return alive ? counter.strikes : 0;
      }
      const started = { owner, period: randomUUID(), strikes: weight, expiresAt: now + windowMs };
      try {
        if (!counter) {
          await this.removeExpired();
          await ref.create(started);
          return weight;
        }
        if (!alive) {
          await ref.patch(started, "period", counter.period);
          return weight;
        }
        const updated = await Fail2BanCounter.getRepository().incrementAttributes(
          ref.getPrimaryKey(),
          { strikes: weight } as any,
          "period" as any,
          counter.period as any
        );
        return updated?.strikes ?? (await ref.get()).strikes;
      } catch (err) {
        if (!isConditionFailure(err) && !WebdaError.isNotFound(err) && (counter || !(await ref.exists()))) {
          throw err;
        }
      }
    }
    return undefined;
  }

  /** @override */
  async resetCounter(key: string, local: boolean = false): Promise<void> {
    await super.resetCounter(key);
    if (local) {
      return;
    }
    try {
      const owner = await Fail2BanCounter.ownerOf(key);
      const ref = this.counterRef(owner);
      const counter: Fail2BanCounter | null | undefined = await ref.getOrNull();
      if (counter?.owner === owner) {
        await Fail2BanCounter.getRepository().delete(ref.getPrimaryKey(), "period" as any, counter.period as any);
      }
    } catch (err) {
      if (!isConditionFailure(err) && !WebdaError.isNotFound(err)) {
        // The window ends by itself: the ban that follows does not wait for it
        useLog("WARN", "Fail2Ban cannot reset a counter in the store", err);
      }
    }
  }

  /** @override */
  async setBan(record: BanRecord): Promise<void> {
    await this.removeExpired();
    const { key, reason, action, bannedAt, expiresAt, strikes } = record;
    const entry: any = {
      uuid: Fail2BanEntry.idOf(key),
      key,
      reason,
      action,
      bannedAt,
      expiresAt: expiresAt ?? 0,
      strikes
    };
    const ref = Fail2BanEntry.ref(Fail2BanEntry.idOf(key) as any);
    // The upsert looks for the entry first: another call can create it, or lift the ban, before the write
    for (let attempt = 1; ; attempt++) {
      try {
        await ref.upsert(entry);
        return;
      } catch (err) {
        const lifted = WebdaError.isNotFound(err);
        if (!lifted && (attempt === SET_BAN_ATTEMPTS || !(await ref.exists()))) {
          throw err;
        }
        if (attempt === SET_BAN_ATTEMPTS) {
          return;
        }
      }
    }
  }

  /** @override */
  async getBan(key: string): Promise<BanRecord | undefined> {
    const entry = await Fail2BanEntry.ref(Fail2BanEntry.idOf(key) as any).getOrNull();
    return entry ? this.toRecord(entry) : undefined;
  }

  /** @override */
  async removeBan(key: string): Promise<void> {
    if (await this.getBan(key)) {
      await Fail2BanEntry.ref(Fail2BanEntry.idOf(key) as any).delete();
    }
  }

  /** @override */
  async listBans(): Promise<BanRecord[]> {
    const bans: BanRecord[] = [];
    for await (const entry of Fail2BanEntry.iterate("")) {
      const record = this.toRecord(entry as Fail2BanEntry);
      if (record) {
        bans.push(record);
      }
    }
    return bans;
  }

  /**
   * Active ban of an entry
   * @param entry - stored entry
   * @returns the ban, undefined when it has expired
   */
  protected toRecord(entry: ReadOnly<Fail2BanEntry>): BanRecord | undefined {
    const { key, reason, action, bannedAt, expiresAt, strikes } = entry;
    if (expiresAt && this.now() >= expiresAt) {
      return undefined;
    }
    return { key, reason, action, bannedAt, expiresAt: expiresAt || undefined, strikes };
  }

  /**
   * Remove the expired bans and counters from the store, at most once per `sweepIntervalMs`
   */
  protected async removeExpired(): Promise<void> {
    const now = this.now();
    if (now < this.nextRemoval) {
      return;
    }
    this.nextRemoval = now + this.sweepIntervalMs;
    try {
      for await (const { uuid, expiresAt } of Fail2BanEntry.iterate("expiresAt > 0 AND expiresAt <= ?", [now])) {
        // Not a ban that was renewed since the query
        await Fail2BanEntry.getRepository().delete(uuid as any, "expiresAt" as any, expiresAt as any);
      }
      for await (const { uuid, period } of Fail2BanCounter.iterate("expiresAt <= ?", [now])) {
        await Fail2BanCounter.getRepository().delete(uuid as any, "period" as any, period as any);
      }
    } catch (err) {
      // An expired ban has no effect: the next removal takes it
      useLog("WARN", "Fail2Ban cannot remove the expired bans", err);
    }
  }
}

/**
 * Address under which a client is counted and banned
 *
 * An IPv6 client usually owns a whole prefix and can change address inside it at will: its addresses are grouped by
 * that prefix. The clients behind an IPv4 translator (`64:ff9b::/96`) are told apart by their IPv4 address. An IPv4
 * address, or a value that is not an address, is returned in its canonical form
 * @param ip - the client address
 * @param ipv6PrefixLength - length of the IPv6 prefix that identifies one client; 128 keeps each address apart
 * @returns the address, or the IPv6 network in CIDR notation (`2001:db8:1:2::/64`)
 */
export function groupAddress(ip: string, ipv6PrefixLength: number): string {
  const value = normalizeIp(ip);
  const address = value.split("%")[0];
  if (isIP(address) !== 6 || ipv6PrefixLength >= 128) {
    return value;
  }
  const [head, tail] = address.split("::");
  const before = head ? head.split(":") : [];
  const after = tail ? tail.split(":") : [];
  const expanded = [...before, ...new Array(8 - before.length - after.length).fill("0"), ...after];
  if (expanded.slice(0, 6).join(":") === "64:ff9b:0:0:0:0") {
    return expanded
      .slice(6)
      .map(group => parseInt(group, 16))
      .flatMap(group => [group >> 8, group & 0xff])
      .join(".");
  }
  const groups = expanded.map((group, index) => {
    const bits = Math.min(16, Math.max(0, ipv6PrefixLength - 16 * index));
    return (parseInt(group, 16) & (0xffff << (16 - bits)) & 0xffff).toString(16);
  });
  return `${normalizeIp(groups.join(":"))}/${ipv6PrefixLength}`;
}
