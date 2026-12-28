import bcrypt from "bcryptjs";
import { randomBytes, scrypt, type ScryptOptions, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import * as WebdaError from "../errors/errors.js";
import { Throttled } from "../errors/mfa.js";
import { Action } from "./decorator.js";
import { useDynamicService } from "../core/hooks.js";
import { countAttempt, uncountAttempt, type ThrottleParameters } from "../utils/throttle.js";
import type { User } from "./user.model.js";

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
 * Who asks for a password hash: decides which place it takes in the queue
 */
export interface PasswordCaller {
  /** Client address, device or user: only `perSource` hashes of the same one wait at once */
  source?: string;
  /** The caller already logged in to the account: served first, and may use the reserved places */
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
   * Places of the queue only given to the callers that already logged in to the account
   * @default a quarter of `queue`
   * @minimum 0
   */
  reserved: number;
  /**
   * Places of the queue the same source may take
   * @default a quarter of `queue`, at least 1
   * @minimum 1
   */
  perSource: number;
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
    reserved: options.reserved ?? Math.floor(queue / 4),
    perSource: options.perSource ?? Math.max(1, Math.floor(queue / 4))
  };
}

let hashing: PasswordHashing = hashingOptions();
let running = 0;
let waiting: { caller: PasswordCaller; start: () => void }[] = [];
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
 * Check whether a hash may wait for its turn
 * @param caller - who asks for it
 * @returns false when the queue has no place for this caller
 */
function mayWait(caller: PasswordCaller): boolean {
  if (waiting.length >= hashing.queue - (caller.known ? 0 : hashing.reserved)) {
    return false;
  }
  return !caller.source || waiting.filter(w => w.caller.source === caller.source).length < hashing.perSource;
}

/**
 * Run a hash computation when one of the `concurrency` slots is free, the known callers first
 * @param work - the computation
 * @param caller - who asks for it
 * @returns its result
 * @throws PasswordBusy when the queue has no place for this caller
 */
async function whenFree<T>(work: () => Promise<T>, caller: PasswordCaller = {}): Promise<T> {
  if (running < hashing.concurrency) {
    running++;
  } else if (!mayWait(caller)) {
    throw new PasswordBusy();
  } else {
    // The slot of a finished computation is handed over: `running` does not change
    await new Promise<void>(start => waiting.push({ caller, start }));
  }
  try {
    return await work();
  } finally {
    const next = waiting.find(w => w.caller.known) ?? waiting[0];
    if (next) {
      waiting = waiting.filter(w => w !== next);
      next.start();
    } else {
      running--;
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
 * @param plain - candidate password
 * @param caller - who asks for it
 * @returns false
 */
export async function verifyDummyPassword(plain: string, caller?: PasswordCaller): Promise<boolean> {
  return whenFree(async () => {
    dummyHash ??= hashPassword(randomBytes(16).toString("base64url"));
    return verifyHash(`${plain}`, await dummyHash);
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
   * scrypt hash (or bcrypt hash of an earlier version), never output
   * @serverOnly
   */
  __hash?: string;
  /** Last change, ms since epoch */
  changedAt?: number;

  /**
   * Owning user (set by behavior hydration)
   * @returns the user or undefined when detached
   */
  protected getUser(): User | undefined {
    return (this as any).parent?.instance;
  }

  /**
   * Check whether it has password
   * @returns true when a password is set
   */
  hasPassword(): boolean {
    return typeof this.__hash === "string" && this.__hash.length > 0;
  }

  /**
   * Compare a candidate with the stored hash
   * @param plain - candidate password
   * @param caller - who asks for it
   * @returns true when it matches
   * @throws PasswordBusy when too many hashes are already waiting to be computed
   */
  async verify(plain: string, caller?: PasswordCaller): Promise<boolean> {
    if (!this.hasPassword() || typeof plain !== "string") {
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
    this.__hash = await whenFree(() => hashPassword(plain), caller);
  }

  /**
   * Validate against the policy and store a new hash (does not save the user)
   * @param plain - new password
   * @param caller - who asks for it
   */
  async set(plain: string, caller?: PasswordCaller): Promise<void> {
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
   * Set the change timestamp, on the owner too
   * @param changedAt - change timestamp
   */
  protected stamp(changedAt: number): void {
    this.changedAt = changedAt;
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
    const user: any = this.getUser();
    const counted = { ...user };
    if (user) {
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
    const caller = { known: true, source: user?.getUUID() };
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
    }
    await user?.save();
    await (useDynamicService("TokenService") as any)?.revokeUser?.(user?.getUUID());
  }
}
