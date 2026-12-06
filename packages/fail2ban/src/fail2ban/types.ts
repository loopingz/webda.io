import { CacheStorage } from "@webda/cache";
import type { IWebContext, OperationContext, OperationDefinition } from "@webda/core";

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
export type AbuseAnalyzerPhase = "operation" | "operationSuccess" | "operationFailure" | "result";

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
 * Default {@link Fail2BanStorage} implementation backed by `@webda/cache` {@link CacheStorage}
 */
export class CacheFail2BanStorage implements Fail2BanStorage {
  /** Cache storing rolling strike counters */
  protected readonly counters: CacheStorage;
  /** Cache storing active bans */
  protected readonly bans: CacheStorage;

  /**
   * Create a cache-backed Fail2Ban storage
   * @param maxEntries - maximum tracked keys/bans in memory (default 50000)
   */
  constructor(maxEntries: number = 50_000) {
    this.counters = new CacheStorage({ maxSize: maxEntries });
    this.bans = new CacheStorage({ maxSize: maxEntries });
  }

  /** @override */
  async increment(key: string, weight: number, windowMs: number): Promise<number> {
    const now = Date.now();
    const existing = this.counters.get(key)?.value as { count: number; resetAt: number } | undefined;
    if (!existing || now >= existing.resetAt) {
      const next = { count: weight, resetAt: now + windowMs };
      this.counters.set(key, { value: next, timestamp: now });
      return weight;
    }
    existing.count += weight;
    this.counters.set(key, { value: existing, timestamp: now });
    return existing.count;
  }

  /** @override */
  async resetCounter(key: string): Promise<void> {
    this.counters.delete(key);
  }

  /** @override */
  async setBan(record: BanRecord): Promise<void> {
    this.bans.set(record.key, { value: record, timestamp: Date.now() });
  }

  /** @override */
  async getBan(key: string): Promise<BanRecord | undefined> {
    const entry = this.bans.get(key);
    if (!entry) {
      return undefined;
    }
    const record = entry.value as BanRecord;
    if (record.expiresAt !== undefined && Date.now() >= record.expiresAt) {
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
    const now = Date.now();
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
