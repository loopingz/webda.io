import bcrypt from "bcryptjs";
import { hkdfSync, randomBytes, scrypt, type ScryptOptions, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import * as WebdaError from "../errors/errors.js";
import { Throttled } from "../errors/mfa.js";
import { Action } from "./decorator.js";
import { useDynamicService } from "../core/hooks.js";
import { useContext } from "../contexts/execution.js";
import {
  countAttempt,
  isConditionFailure,
  networkPrefix,
  uncountAttempt,
  type ThrottleParameters
} from "../utils/throttle.js";
import type { User } from "./user.model.js";
import { forUpdate, markChanged, saveWhen } from "@webda/models";

/** Rule a candidate password must satisfy */
export interface PasswordPolicy {
  /**
   * Validate operation
   * @param password - candidate password
   * @param user - user setting it, when known
   * @returns true when acceptable
   */
  validate(password: string, user?: User): Promise<boolean>;
}

/** Separates the fingerprint of a password hash from any other keyed digest */
const FINGERPRINT_LABEL = "webda:password-fingerprint:v1";

/**
 * Longest password, in bytes of its UTF-8 form: a longer one is neither hashed nor compared. A hash reads the whole
 * password, and a login is not authenticated: megabytes sent as a password would each be a hash to compute
 */
export const MAX_PASSWORD_BYTES = 1024;

/** What bcrypt reads of a password, in bytes: the rest would be ignored, so a longer one is not set with it */
export const MAX_BCRYPT_PASSWORD_BYTES = 72;

/**
 * Whether a password is too long to be hashed
 * @param plain - the password
 * @param limit - the most bytes it has
 * @returns true over the limit
 */
function isTooLong(plain: string, limit: number = MAX_PASSWORD_BYTES): boolean {
  // A character is at least one byte: a longer text is not measured
  return plain.length > limit || Buffer.byteLength(plain, "utf8") > limit;
}

const DEFAULT_POLICY: PasswordPolicy = { validate: async p => /.{8,}/.test(p) };
let currentPolicy: PasswordPolicy = DEFAULT_POLICY;

/**
 * Replace the active password policy (undefined restores the default `.{8,}`)
 * @param policy - the policy
 */
export function registerPasswordPolicy(policy: PasswordPolicy | undefined): void {
  currentPolicy = policy ?? DEFAULT_POLICY;
}

/**
 * Get the active password policy
 * @returns the policy
 */
export function usePasswordPolicy(): PasswordPolicy {
  return currentPolicy;
}

/** Raised when a password does not satisfy the active policy (400 PASSWORD_POLICY) */
export class PasswordPolicyError extends WebdaError.HttpError {
  /**
   * Create a new PasswordPolicyError instance
   * @param message - error message
   */
  constructor(message: string = "Password does not match the policy") {
    super(message, 400);
    this.code = "PASSWORD_POLICY";
  }
}

/**
 * Who asks for a password hash: decides when it is computed
 */
export interface PasswordCaller {
  /**
   * Network of the client (see `networkPrefix`): the hashes of different networks are computed in turn, so a caller
   * that asks for many only delays its own
   */
  network?: string;
  /** The caller already logged in to the account: served first among the ones of its network */
  known?: boolean;
}

/** Cost of a password hash, and how many may be computed or wait at once in this process */
export interface PasswordHashing {
  /**
   * Algorithm of the new hashes. The hashes of both are always verified. Keep `bcrypt` while instances of a version
   * that only knows bcrypt still run on the same data, or may be deployed again: a scrypt hash is then replaced by a
   * bcrypt one at the next login
   * @default "scrypt"
   */
  algorithm: "scrypt" | "bcrypt";
  /**
   * log2 of the scrypt work factor: 15 is 32 MiB of memory per hash
   * @default 15
   * @minimum 10
   * @maximum 20
   */
  cost: number;
  /**
   * scrypt parallelization: multiplies the time of a hash, not its memory. OWASP recommends 3 with a cost of 15
   * (2 with 16, 1 with 17)
   * @default 3
   * @minimum 1
   * @maximum 16
   */
  parallelization: number;
  /**
   * Hashes computed at the same time. They run in the libuv thread pool (4 threads unless `UV_THREADPOOL_SIZE` says
   * otherwise) that file and DNS operations also use: keep it below the size of the pool
   * @default 2
   * @minimum 1
   */
  concurrency: number;
  /**
   * Hashes allowed to wait for their turn; one more is refused with {@link PasswordBusy}
   * @default 32
   * @minimum 0
   */
  queue: number;
  /**
   * Hashes one network may have waiting
   * @default a quarter of `queue`, at least 1
   * @minimum 1
   */
  perNetwork: number;
}

/** Work factor of the bcrypt hashes, the one of the earlier versions */
const BCRYPT_COST = 10;

/**
 * Complete hashing options with the defaults
 * @param options - the options to change
 * @returns all the options
 */
function hashingOptions(options: Partial<PasswordHashing> = {}): PasswordHashing {
  const queue = options.queue ?? 32;
  return {
    algorithm: options.algorithm ?? "scrypt",
    cost: options.cost ?? 15,
    parallelization: options.parallelization ?? 3,
    concurrency: options.concurrency ?? 2,
    queue,
    perNetwork: options.perNetwork ?? Math.max(1, Math.floor(queue / 4))
  };
}

let hashing: PasswordHashing = hashingOptions();

/** A hash waiting for its turn */
interface WaitingHash {
  /** Who asks for it */
  known: boolean;
  /** Computes it */
  start: () => void;
  /** Gives up */
  refuse: (err: Error) => void;
}

/** Hashes of one network */
interface NetworkQueue {
  /** Hashes being computed */
  running: number;
  /** Hashes waiting, the ones of known callers first */
  waiting: WaitingHash[];
}

let running = 0;
/** Networks with a hash running or waiting: the first one that may run is the next one served */
const networks = new Map<string, NetworkQueue>();
let dummyHash: Promise<string> | undefined;

/**
 * Replace the password hashing options of this process (undefined restores the defaults)
 * @param options - the options to change
 */
export function registerPasswordHashing(options?: Partial<PasswordHashing>): void {
  hashing = hashingOptions(options);
  dummyHash = undefined;
}

/**
 * Get the password hashing options of this process
 * @returns the options
 */
export function usePasswordHashing(): PasswordHashing {
  return hashing;
}

/** Raised when too many password hashes are already waiting to be computed (503 PASSWORD_BUSY) */
export class PasswordBusy extends WebdaError.ServiceUnavailable {
  /**
   * Create a new PasswordBusy instance
   * @param message - error message
   */
  constructor(message: string = "Too many password checks in progress, retry later") {
    super(message);
  }
}

/**
 * Start the hashes that may run, one network after the other. A network uses at most half of the slots (rounded up):
 * with two slots or more, another one does not wait for its hashes to end
 */
function serve(): void {
  const share = Math.max(1, Math.ceil(hashing.concurrency / 2));
  while (running < hashing.concurrency) {
    const next = [...networks].find(([, queue]) => queue.waiting.length && queue.running < share);
    if (!next) {
      return;
    }
    const [network, queue] = next;
    // Served last from now on
    networks.delete(network);
    networks.set(network, queue);
    running++;
    queue.running++;
    (queue.waiting.shift() as WaitingHash).start();
  }
}

/**
 * Refuse a waiting hash when there are too many: the one of the network that has the most, so a new network finds a
 * place whatever another one asks for. Between networks with one each, a known caller stays
 * @param newest - network of the last hash added
 */
function shed(newest: NetworkQueue): void {
  const queues = [...networks.values()];
  const total = queues.reduce((sum, queue) => sum + queue.waiting.length, 0);
  let target: NetworkQueue | undefined;
  if (newest.waiting.length > hashing.perNetwork) {
    target = newest;
  } else if (total > hashing.queue) {
    // The newest first: at equality, what already waits is kept
    target = [newest, ...queues].reduce((worst, queue) => {
      const more = queue.waiting.length - worst.waiting.length;
      return more > 0 || (more === 0 && worst.waiting.at(-1)?.known && !queue.waiting.at(-1)?.known) ? queue : worst;
    });
  }
  target?.waiting.pop()?.refuse(new PasswordBusy());
}

/**
 * Run a hash computation when its turn comes
 * @param work - the computation
 * @param caller - who asks for it
 * @returns its result
 * @throws PasswordBusy when the queue has no place for this caller, or not anymore
 */
async function whenFree<T>(work: () => Promise<T>, caller: PasswordCaller = {}): Promise<T> {
  const network = caller.network ?? "";
  const queue = networks.get(network) ?? { running: 0, waiting: [] };
  networks.set(network, queue);
  try {
    await new Promise<void>((start, refuse) => {
      const hash = { known: !!caller.known, start, refuse };
      const rank = hash.known ? queue.waiting.findIndex(other => !other.known) : -1;
      queue.waiting.splice(rank < 0 ? queue.waiting.length : rank, 0, hash);
      serve();
      shed(queue);
    });
    try {
      return await work();
    } finally {
      running--;
      queue.running--;
      serve();
    }
  } finally {
    if (!queue.running && !queue.waiting.length && networks.get(network) === queue) {
      networks.delete(network);
    }
  }
}

/**
 * Derive a key with scrypt, in the libuv thread pool
 * @param plain - password
 * @param salt - salt
 * @param cost - log2 of the work factor
 * @param r - block size
 * @param p - parallelization
 * @param length - key length
 * @returns the key
 */
function derive(plain: string, salt: Buffer, cost: number, r: number, p: number, length: number): Promise<Buffer> {
  const options: ScryptOptions = { N: 2 ** cost, r, p, maxmem: 256 * 2 ** cost * r };
  return (promisify(scrypt) as (...args: unknown[]) => Promise<Buffer>)(plain, salt, length, options);
}

/**
 * The most bytes of a password the current algorithm hashes
 * @returns the limit of a new password
 */
function hashedBytes(): number {
  return hashing.algorithm === "bcrypt" ? MAX_BCRYPT_PASSWORD_BYTES : MAX_PASSWORD_BYTES;
}

/**
 * Hash a password with the current algorithm and cost
 * @param plain - password
 * @returns a bcrypt hash or `$scrypt$ln=<cost>,r=8,p=<parallelization>$<salt>$<key>`, salt and key in base64url
 */
async function hashPassword(plain: string): Promise<string> {
  if (hashing.algorithm === "bcrypt") {
    return bcrypt.hash(plain, BCRYPT_COST);
  }
  const salt = randomBytes(16);
  const key = await derive(plain, salt, hashing.cost, 8, hashing.parallelization, 32);
  return `${scryptPrefix()}${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/**
 * Return the beginning of a hash made at the current cost
 * @returns the beginning of a hash made at the current cost
 */
function scryptPrefix(): string {
  return `$scrypt$ln=${hashing.cost},r=8,p=${hashing.parallelization}$`;
}

/**
 * Compare a password with a stored hash, whatever its algorithm
 * @param plain - candidate password
 * @param stored - stored hash
 * @returns true when it matches
 */
async function verifyHash(plain: string, stored: string): Promise<boolean> {
  // bcryptjs runs on the event loop: such a hash is replaced at the first successful login
  return stored.startsWith("$scrypt$") ? scryptVerify(plain, stored) : bcrypt.compare(plain, stored);
}

/**
 * Compare a password with a scrypt hash, with the cost the hash was made at
 * @param plain - candidate password
 * @param stored - stored hash
 * @returns true when it matches
 */
async function scryptVerify(plain: string, stored: string): Promise<boolean> {
  const match = /^\$scrypt\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d{1,2})\$([\w-]+)\$([\w-]+)$/.exec(stored);
  if (!match) {
    return false;
  }
  const [cost, r, p] = match.slice(1, 4).map(Number);
  // A stored hash never asks for more than this server would compute
  if (cost > 20 || r > 16 || p > 16) {
    return false;
  }
  const expected = Buffer.from(match[5], "base64url");
  const key = await derive(plain, Buffer.from(match[4], "base64url"), cost, r, p, expected.length);
  return timingSafeEqual(key, expected);
}

/**
 * Spend the time of a password check on a hash nobody knows the password of: a login for an account that does not
 * exist then costs what a login for an existing one costs
 *
 * A password too long to be one costs nothing, like for an existing account ({@link Password.verify})
 * @param plain - candidate password
 * @param caller - who asks for it
 * @returns false
 */
export async function verifyDummyPassword(plain: string, caller?: PasswordCaller): Promise<boolean> {
  const candidate = `${plain}`;
  if (isTooLong(candidate)) {
    return false;
  }
  return whenFree(async () => {
    dummyHash ??= hashPassword(randomBytes(16).toString("base64url"));
    return verifyHash(candidate, await dummyHash);
  }, caller);
}

const DEFAULT_THROTTLE: ThrottleParameters = { failedBeforeDelay: 3, lockout: 900000 };
let currentThrottle: ThrottleParameters = DEFAULT_THROTTLE;

/**
 * Replace the throttle of the current password checks of {@link Password.change} (undefined restores the default:
 * 3 free attempts, then a delay doubling from 1 s to 15 min)
 * @param throttle - the throttle
 */
export function registerPasswordThrottle(throttle: ThrottleParameters | undefined): void {
  currentThrottle = throttle ?? DEFAULT_THROTTLE;
}

/**
 * Non-enumerable flag set on a User whose data carried a v3 top-level `__password` mapped onto `password` at
 * hydration: its stored record still has the v3 layout until it is saved again (`webda auth migrate`)
 */
export const V3_PASSWORD_MAPPED = Symbol("v3PasswordMapped");

/**
 * Password credential of a user: hash and change timestamp
 *
 * Hashes are scrypt (`$scrypt$ln=15,r=8,p=3$salt$key`), computed off the event loop, a bounded number at a time (see
 * {@link PasswordHashing}). A bcrypt hash stored by an earlier version still verifies; {@link Password.upgrade}
 * replaces it at the next login.
 * @WebdaBehavior Webda/Password
 */
export class Password {
  /**
   * scrypt hash (or bcrypt hash of an earlier version): never output, and never part of what is serialized
   * @critical
   */
  __hash?: string;
  /** Last change, ms since epoch */
  changedAt?: number;

  /**
   * Owning user (set by behavior hydration)
   * @returns the editable form of the user, that records what is changed on it, or undefined when detached
   */
  protected getUser(): User | undefined {
    const user = (this as any).parent?.instance;
    return user && forUpdate(user);
  }

  /**
   * Tell the owner that this password changed: its next save writes it
   */
  private changed(): void {
    const { instance, attribute } = (this as any).parent ?? {};
    if (instance && attribute) markChanged(forUpdate(instance), [attribute]);
  }

  /**
   * Check whether it has password
   * @returns true when a password is set
   */
  hasPassword(): boolean {
    return typeof this.__hash === "string" && this.__hash.length > 0;
  }

  /**
   * A value that changes when the password does and tells nothing of its hash: what an event, a token or a comparison
   * carries in place of the hash. A key derived from the stored hash (HKDF), under a fixed label: the same for every
   * instance of the application, and of no use where a hash is expected
   * @returns the fingerprint, undefined without password
   */
  fingerprint(): string | undefined {
    return this.hasPassword()
      ? Buffer.from(hkdfSync("sha256", this.__hash as string, "", FINGERPRINT_LABEL, 32)).toString("base64url")
      : undefined;
  }

  /**
   * Compare a candidate with the stored hash
   * @param plain - candidate password
   * @param caller - who asks for it
   * @returns true when it matches, false without computing anything for a candidate over {@link MAX_PASSWORD_BYTES}
   * @throws PasswordBusy when too many hashes are already waiting to be computed
   */
  async verify(plain: string, caller?: PasswordCaller): Promise<boolean> {
    if (!this.hasPassword() || typeof plain !== "string" || isTooLong(plain)) {
      return false;
    }
    const hash = this.__hash as string;
    try {
      return await whenFree(() => verifyHash(plain, hash), caller);
    } catch (err) {
      if (err instanceof PasswordBusy) {
        throw err;
      }
      // Malformed stored hash
      return false;
    }
  }

  /**
   * Check whether the stored hash was made with another algorithm or cost than the current ones
   * @returns true when {@link upgrade} should replace it
   */
  needsUpgrade(): boolean {
    const current = hashing.algorithm === "bcrypt" ? "$2" : scryptPrefix();
    return this.hasPassword() && !(this.__hash as string).startsWith(current);
  }

  /**
   * Hash again, with the current algorithm and cost, the password that was just verified. It is the same password:
   * neither the policy nor the change timestamp are involved (does not save the user)
   * @param plain - the verified password
   * @param caller - who asks for it
   */
  async upgrade(plain: string, caller?: PasswordCaller): Promise<void> {
    // bcrypt would ignore the end of a password another algorithm read whole: its hash is kept
    if (isTooLong(plain, hashedBytes())) {
      return;
    }
    this.__hash = await whenFree(() => hashPassword(plain), caller);
    this.changed();
  }

  /**
   * Validate against the policy and store a new hash (does not save the user)
   * @param plain - new password
   * @param caller - who asks for it
   * @throws PasswordPolicyError for a password the policy refuses, or over {@link MAX_PASSWORD_BYTES}
   * ({@link MAX_BCRYPT_PASSWORD_BYTES} when the hashes are bcrypt)
   */
  async set(plain: string, caller?: PasswordCaller): Promise<void> {
    if (typeof plain === "string" && isTooLong(plain, hashedBytes())) {
      throw new PasswordPolicyError(`A password has at most ${hashedBytes()} bytes`);
    }
    if (typeof plain !== "string" || !(await usePasswordPolicy().validate(plain, this.getUser()))) {
      throw new PasswordPolicyError();
    }
    this.__hash = await whenFree(() => hashPassword(plain), caller);
    this.stamp(Date.now());
  }

  /**
   * Store an existing hash (migration)
   * @param hash - scrypt or bcrypt hash
   * @param changedAt - change timestamp
   */
  setHash(hash: string, changedAt: number = Date.now()): void {
    this.__hash = hash;
    this.stamp(changedAt);
  }

  /**
   * Set the change timestamp, on the owner too: the cookie sessions, device cookies and recovery links older than it
   * end, even when the password stays the same (does not save the user)
   * @param changedAt - change timestamp
   */
  stamp(changedAt: number): void {
    this.changedAt = changedAt;
    this.changed();
    const user = this.getUser();
    if (user) {
      user.__credentialChangedAt = changedAt;
    }
  }

  /**
   * Change the password of the owning user
   *
   * The checks of the current password are counted on the owner (`_passwordAttempts`, `_lastPasswordAttemptAt`)
   * before the password is compared, see {@link registerPasswordThrottle}.
   * @param current - current password
   * @param next - new password
   * @throws Throttled when the current password was checked too many times
   */
  @Action({ rest: { method: "PUT" } })
  async change(current: string, next: string): Promise<void> {
    const ip = useContext<any>()?.getHttpContext?.()?.getClientIp?.();
    await this.changeFrom(networkPrefix(ip), current, next);
  }

  /**
   * {@link change} for a caller that is not the one of the current context
   * @param network - network of the client (see `networkPrefix`)
   * @param current - current password
   * @param next - new password
   * @param unchanged - other values the stored user must still hold, by attribute (dotted for a nested one): what the
   *   caller changed on the user from them, like its keys, is written with the password
   * @throws Throttled when the current password was checked too many times
   * @throws Conflict when the password, or one of these values, was changed by another request meanwhile
   */
  async changeFrom(
    network: string,
    current: string,
    next: string,
    unchanged: Record<string, unknown> = {}
  ): Promise<void> {
    const user: any = this.getUser();
    const changedAt = user?.__credentialChangedAt;
    const counted = { ...user };
    if (user) {
      const keys = user.keys;
      if (keys?.isSetup?.() && keys?.hasEscrow?.("password") && !("keys.__revision" in unchanged)) {
        throw new WebdaError.PreconditionFailed(
          "The password escrow of the new password is required; use Auth.Password.Change"
        );
      }
      // An undeclared counter is not loaded with the owner: its attempts would never be delayed
      if (typeof user._passwordAttempts !== "number") {
        throw new WebdaError.CodeError(
          "PASSWORD_THROTTLE_UNDECLARED",
          "A model holding a Password must declare _passwordAttempts: number = 0 and _lastPasswordAttemptAt?: number"
        );
      }
      if (await countAttempt(user.ref(), "_passwordAttempts", "_lastPasswordAttemptAt", currentThrottle, user)) {
        throw new Throttled();
      }
    }
    const caller = { known: true, network };
    try {
      if (!(await this.verify(current, caller))) {
        throw new WebdaError.Forbidden("Invalid password");
      }
      await this.set(next, caller);
    } catch (err) {
      if (user && err instanceof PasswordBusy) {
        // Nothing was changed: the attempt is not held against the user
        await uncountAttempt(user.ref(), "_passwordAttempts", "_lastPasswordAttemptAt", currentThrottle, counted);
      }
      throw err;
    }
    if (user) {
      user._passwordAttempts = 0;
      // Counted in the store, not here: the value read may already be 0
      markChanged(user, ["_passwordAttempts"]);
      await this.saveChange(user, { __credentialChangedAt: changedAt, ...unchanged });
    }
    await (useDynamicService("TokenService") as any)?.revokeUser?.(user?.getUUID());
  }

  /**
   * Save the owner with its new password, only if the store still holds what the change was made from
   * @param user - the owner
   * @param unchanged - the values it must hold, by attribute
   * @throws Conflict when one was changed meanwhile
   */
  private async saveChange(user: User, unchanged: Record<string, unknown>): Promise<void> {
    // What the caller changed from these values is written with the password
    markChanged(
      user,
      Object.keys(unchanged).map(path => path.split(".")[0])
    );
    try {
      await saveWhen(user, Object.keys(unchanged), Object.values(unchanged));
    } catch (err) {
      if (isConditionFailure(err)) {
        throw new WebdaError.Conflict("The account was changed meanwhile");
      }
      throw err;
    }
  }
}
