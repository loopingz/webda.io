import { CacheStorage } from "@webda/cache";
import { normalizeIp } from "@webda/core";
import type { IWebContext, OperationContext, OperationDefinition } from "@webda/core";
import { isIP } from "node:net";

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
  /** CAPTCHA tokens refused since the ban: past the limit of the service the ban is no longer liftable */
  captchaFailures?: number;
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
   * Increment a strike counter within a time window and return the updated count
   * @param key - counter key
   * @param weight - amount to add
   * @param windowMs - window duration in milliseconds
   * @returns updated strike count in the current window
   */
  increment(key: string, weight: number, windowMs: number): Promise<number>;

  /**
   * Reset/delete a strike counter
   * @param key - counter key
   */
  resetCounter(key: string): Promise<void>;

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
}

/**
 * Default {@link Fail2BanStorage} implementation, in memory
 *
 * It never holds more than `maxEntries` counters and `maxEntries` bans: expired ones are removed on a regular sweep,
 * and when a new key does not fit, the counter or ban that was written the longest ago is dropped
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
   * Write an entry as the most recent one, dropping the least recently written ones over the limit
   * @param map - counters or bans
   * @param key - entry key
   * @param value - entry value
   * @param now - current time
   */
  protected write(map: CacheStorage, key: string, value: unknown, now: number): void {
    map.delete(key);
    while (map.size >= Math.max(1, this.maxEntries)) {
      map.delete(map.keys().next().value!);
    }
    map.set(key, { value, timestamp: now });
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
 * Address under which a client is counted and banned
 *
 * An IPv6 client usually owns a whole prefix and can change address inside it at will: its addresses are grouped by
 * that prefix. An IPv4 address, or a value that is not an address, is returned in its canonical form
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
  const groups = [...before, ...new Array(8 - before.length - after.length).fill("0"), ...after].map((group, index) => {
    const bits = Math.min(16, Math.max(0, ipv6PrefixLength - 16 * index));
    return (parseInt(group, 16) & (0xffff << (16 - bits)) & 0xffff).toString(16);
  });
  return `${normalizeIp(groups.join(":"))}/${ipv6PrefixLength}`;
}
