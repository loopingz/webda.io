import bcrypt from "bcryptjs";
import { randomBytes, scrypt, type ScryptOptions, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import * as WebdaError from "../errors/errors.js";
import { Throttled } from "../errors/mfa.js";
import { Action } from "./decorator.js";
import { useDynamicService } from "../core/hooks.js";
import { countAttempt, type ThrottleParameters } from "../utils/throttle.js";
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

/** Cost of a password hash, and how many may be computed or wait at once in this process */
export interface PasswordHashing {
  /**
   * log2 of the scrypt work factor: 15 is 32 MiB of memory per hash
   * @default 15
   * @minimum 10
   * @maximum 20
   */
  cost: number;
  /**
   * Hashes computed at the same time. They run in the libuv thread pool (4 threads unless `UV_THREADPOOL_SIZE` says
   * otherwise) that file and DNS operations also use: keep it below the size of the pool
   * @default 2
   * @minimum 1
   */
  concurrency: number;
  /**
   * Hashes allowed to wait for their turn; one more is refused with {@link PasswordBusy}
   * @default 64
   * @minimum 0
   */
  queue: number;
}

const DEFAULT_HASHING: PasswordHashing = { cost: 15, concurrency: 2, queue: 64 };
let hashing: PasswordHashing = DEFAULT_HASHING;
let running = 0;
const waiting: (() => void)[] = [];
let dummyHash: Promise<string> | undefined;

/**
 * Replace the password hashing options of this process (undefined restores the defaults)
 * @param options - the options to change
 */
export function registerPasswordHashing(options?: Partial<PasswordHashing>): void {
  hashing = {
    cost: options?.cost ?? DEFAULT_HASHING.cost,
    concurrency: options?.concurrency ?? DEFAULT_HASHING.concurrency,
    queue: options?.queue ?? DEFAULT_HASHING.queue
  };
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
 * Run a hash computation when one of the `concurrency` slots is free
 * @param work - the computation
 * @returns its result
 * @throws PasswordBusy when `queue` computations are already waiting
 */
async function whenFree<T>(work: () => Promise<T>): Promise<T> {
  if (running < hashing.concurrency) {
    running++;
  } else if (waiting.length >= hashing.queue) {
    throw new PasswordBusy();
  } else {
    // The slot of a finished computation is handed over: `running` does not change
    await new Promise<void>(resolve => waiting.push(resolve));
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) {
      next();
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
 * Hash a password with scrypt at the current cost
 * @param plain - password
 * @returns `$scrypt$ln=<cost>,r=8,p=1$<salt>$<key>`, salt and key in base64url
 */
async function scryptHash(plain: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(plain, salt, hashing.cost, 8, 1, 32);
  return `${scryptPrefix()}${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/**
 * Return the beginning of a hash made at the current cost
 * @returns the beginning of a hash made at the current cost
 */
function scryptPrefix(): string {
  return `$scrypt$ln=${hashing.cost},r=8,p=1$`;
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
 * @returns false
 */
export async function verifyDummyPassword(plain: string): Promise<boolean> {
  return whenFree(async () => {
    dummyHash ??= scryptHash(randomBytes(16).toString("base64url"));
    return scryptVerify(`${plain}`, await dummyHash);
  });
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
 * Hashes are scrypt (`$scrypt$ln=15,r=8,p=1$salt$key`), computed off the event loop, a bounded number at a time (see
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
   * @returns true when it matches
   * @throws PasswordBusy when too many hashes are already waiting to be computed
   */
  async verify(plain: string): Promise<boolean> {
    if (!this.hasPassword() || typeof plain !== "string") {
      return false;
    }
    const hash = this.__hash as string;
    try {
      // bcryptjs runs on the event loop: such a hash is replaced at the first successful login
      return await whenFree(() =>
        hash.startsWith("$scrypt$") ? scryptVerify(plain, hash) : bcrypt.compare(plain, hash)
      );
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
    return this.hasPassword() && !(this.__hash as string).startsWith(scryptPrefix());
  }

  /**
   * Hash again, with the current algorithm and cost, the password that was just verified. It is the same password:
   * neither the policy nor the change timestamp are involved (does not save the user)
   * @param plain - the verified password
   */
  async upgrade(plain: string): Promise<void> {
    this.__hash = await whenFree(() => scryptHash(plain));
  }

  /**
   * Validate against the policy and store a new hash (does not save the user)
   * @param plain - new password
   */
  async set(plain: string): Promise<void> {
    if (typeof plain !== "string" || !(await usePasswordPolicy().validate(plain, this.getUser()))) {
      throw new PasswordPolicyError();
    }
    this.__hash = await whenFree(() => scryptHash(plain));
    this.changedAt = Date.now();
  }

  /**
   * Store an existing hash (migration)
   * @param hash - scrypt or bcrypt hash
   * @param changedAt - change timestamp
   */
  setHash(hash: string, changedAt: number = Date.now()): void {
    this.__hash = hash;
    this.changedAt = changedAt;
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
    if (!(await this.verify(current))) {
      throw new WebdaError.Forbidden("Invalid password");
    }
    await this.set(next);
    if (user) {
      user._passwordAttempts = 0;
    }
    await user?.save();
    await (useDynamicService("TokenService") as any)?.revokeUser?.(user?.getUUID());
  }
}
