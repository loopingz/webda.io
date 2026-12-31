import { Parameters } from "../application/parameters.js";
import { useBehaviorParameters } from "../application/modelconfiguration.js";
import crypto from "node:crypto";
import { ASSIGN_ALL, assignAll, forUpdate, markChanged, saveWhen } from "@webda/models";
import { operationIdSegment } from "@webda/utils";
import type { Session } from "../session/session.js";
import { EncryptedField } from "./encrypted.model.js";
import { Action } from "./decorator.js";
import { verifyTotp } from "../utils/totp.js";
import { countAttempt, type ThrottleParameters } from "../utils/throttle.js";
import * as WebdaError from "../errors/errors.js";
import { InvalidMfaCode, MfaAlreadyEnabled, MfaNotEnabled, Throttled } from "../errors/mfa.js";
import { runAsSystem, useContext } from "../contexts/execution.js";
import { useDynamicService } from "../core/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { writeRevised } from "./revisedbehavior.js";

/** Secret and options for TOTP stored encrypted at rest */
export interface TotpSecret {
  /** Base32 secret */
  secret: string;
  /** HMAC algorithm */
  algorithm: "sha1" | "sha256" | "sha512";
  /** Digits (6 or 8) */
  digits: 6 | 8;
  /** Period in seconds (typically 30) */
  period: number;
}

/** Stored state for one second factor method */
export interface FactorEntry<T = any> {
  /** Secret or credential data encrypted at rest */
  data: EncryptedField<T>;
  /** Timestamp when factor was confirmed/enabled */
  enabledAt?: number;
  /** Timestamp when factor was last used */
  lastUsed?: number;
  /** Last accepted time step for step-based factors (replay protection) */
  lastStep?: number;
}

/**
 * Normalise a recovery code by stripping whitespace/hyphens and lowercasing
 * @param code - raw recovery code
 * @returns normalised string
 */
export function normalizeRecoveryCode(code: string): string {
  return (code ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/** Prefix of a stored recovery code: `$rc1$<salt>$<digest>`, salt and digest in base64url */
const RECOVERY_CODE_PREFIX = "$rc1$";

/** Characters of a recovery code: 32 of them, without the ones that are mistaken for another (i, l, o, u) */
const RECOVERY_CODE_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** Characters of a recovery code: 5 bits each, 80 bits */
const RECOVERY_CODE_LENGTH = 16;

/**
 * Digest of a normalised recovery code with its salt
 * @param code - raw recovery code
 * @param salt - the salt of this stored code
 * @returns the digest
 */
function digestRecoveryCode(code: string, salt: Buffer): Buffer {
  return crypto.createHmac("sha256", salt).update(normalizeRecoveryCode(code)).digest();
}

/**
 * Compute what is stored for a recovery code: a digest with a salt of its own
 *
 * A code has 80 random bits: no password hashing is needed to keep it from whoever reads the stored value, and the
 * salt keeps one computation from testing several codes.
 * @param code - raw recovery code
 * @returns `$rc1$<salt>$<digest>`
 */
export function hashRecoveryCode(code: string): string {
  const salt = crypto.randomBytes(16);
  return `${RECOVERY_CODE_PREFIX}${salt.toString("base64url")}$${digestRecoveryCode(code, salt).toString("base64url")}`;
}

/**
 * Whether a recovery code is the one of a stored value, in constant time
 *
 * A value stored before codes were salted (the SHA-256 of the code, in hex) is still recognised: its code stays
 * usable until the codes are generated again.
 * @param code - raw recovery code
 * @param stored - what was stored for a code
 * @returns true when it is
 */
function matchesRecoveryCode(code: string, stored: unknown): boolean {
  if (typeof stored !== "string") {
    return false;
  }
  let expected: Buffer;
  let actual: Buffer;
  if (stored.startsWith(RECOVERY_CODE_PREFIX)) {
    const [salt, digest] = stored.substring(RECOVERY_CODE_PREFIX.length).split("$");
    expected = Buffer.from(digest ?? "", "base64url");
    actual = digestRecoveryCode(code, Buffer.from(salt, "base64url"));
  } else {
    expected = Buffer.from(stored, "hex");
    actual = crypto.createHash("sha256").update(normalizeRecoveryCode(code)).digest();
  }
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

/**
 * Generate a list of random human-friendly recovery codes, 80 bits each
 * @param count - number of codes to generate (default 10)
 * @returns list of recovery code strings, `xxxx-xxxx-xxxx-xxxx`
 */
export function generateRecoveryCodes(count: number = 10): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    // 256 is a multiple of 32: every character is as likely as another
    const raw = Array.from(crypto.randomBytes(RECOVERY_CODE_LENGTH), byte => RECOVERY_CODE_ALPHABET[byte % 32]).join(
      ""
    );
    codes.push(raw.match(/.{4}/g)!.join("-"));
  }
  return codes;
}

/** Recovery codes issued with the first enabled factor when its provider does not set a count */
const DEFAULT_RECOVERY_CODES = 10;

/** Times a code is checked again because another request wrote the factors meanwhile */
const MAX_CONFLICTS = 5;

/** Audience of the step-up proofs returned by the MFA `verify` action */
export const MFA_PROOF_AUDIENCE = "webda:mfa";

/** Lifetime (s) of a step-up proof */
export const MFA_PROOF_TTL = 300;

/** Public actions of an MFA attribute. */
export type MfaAction = "enroll" | "confirm" | "challenge" | "verify" | "recover" | "disable" | "recoveryCodes";

/** Authentication lifecycle applied only to the configured login MFA attribute. */
export interface LoginMfaPolicy {
  /**
   * Model
   */
  model: string;
  /**
   * Attribute
   */
  attribute: string;
  /**
   * Run operation
   */
  run(mfa: MFA, action: MfaAction, method: string | undefined, next: () => Promise<any>): Promise<any>;
}

/**
 * Select the attribute that completes login in this application instance.
 * @param policy - authentication lifecycle
 */
export function registerLoginMfa(policy: LoginMfaPolicy | undefined): void {
  useInstanceStorage().loginMfa = policy;
}

/**
 * Return the login policy when this exact attribute is configured
 * @param model - model identifier
 * @param attribute - behavior attribute
 * @returns the login policy when this exact attribute is configured
 */
export function useLoginMfa(model: string, attribute: string): LoginMfaPolicy | undefined {
  const policy = useInstanceStorage().loginMfa;
  return policy?.model === model && policy.attribute === attribute ? policy : undefined;
}

/** A second factor method implemented by a service (TOTP, SMS...), available once registered */
export interface SecondFactorProvider {
  /** Method name: key in `MFA.factors` and amr value, e.g. "totp" */
  readonly method: string;
  /** Throttle of the attempts checked with this method */
  readonly throttle?: ThrottleParameters;
  /** Recovery codes issued with the first enabled factor (default 10, 0 disables them) */
  readonly recoveryCodeCount?: number;
  /**
   * Store the pending factor data in `mfa.factors[method]`; the caller saves the owner. A code is sent with
   * {@link MFA.sendOnceWritten}, not here: requests received together would each send one
   * @param mfa - the MFA behavior
   * @param owner - the object holding it
   * @param input - factor-specific enrollment input
   * @returns the enrollment data for the client (e.g. TOTP secret and URI)
   */
  startEnrollment(mfa: MFA, owner: any, input?: any): Promise<any>;
  /**
   * Prepare a new code for a pending or enabled factor (e.g. by SMS) and give its sending to
   * {@link MFA.sendOnceWritten}; the caller saves the owner, then sends. Methods whose codes are generated by the
   * user (TOTP) do not implement it
   * @param mfa - the MFA behavior
   * @param owner - the object holding it
   * @returns the challenge data for the client, never the secret or code
   */
  challenge?(mfa: MFA, owner: any): Promise<any>;
  /**
   * Check a code against the factor data, recording its single use; the caller saves the owner
   * @param mfa - the MFA behavior
   * @param code - submitted code
   * @returns true when the code is valid
   */
  check(mfa: MFA, code: string): Promise<boolean>;
}

/** What a provider sends once the factor data it changed is written, see {@link MFA.sendOnceWritten} */
interface PendingSend {
  /** Sends the code */
  send: () => Promise<unknown>;
  /** Restores the factor data when the code was not sent */
  undo?: () => unknown;
}

/** Not attributes of the behavior: they are never stored nor serialized */
const pendingSends = new WeakMap<object, PendingSend[]>();

/** Result of a step-up verification on an object */
export interface MfaProof {
  /** Method that accepted the code ("recovery" for a recovery code) */
  method: string;
  /** Signed proof bound to the object and the caller, checked with {@link verifyMfaProof} */
  proof: string;
  /** Lifetime of the proof in seconds */
  expiresIn: number;
}

/**
 * Return the second factor providers of the current instance
 * @returns the second factor providers of the current instance
 */
function useSecondFactors(): Map<string, SecondFactorProvider> {
  const storage = useInstanceStorage();
  storage.secondFactors ??= new Map();
  return storage.secondFactors;
}

/**
 * Make a second factor method available to the MFA behavior
 * @param provider - the method implementation
 */
export function registerSecondFactor(provider: SecondFactorProvider): void {
  useSecondFactors().set(provider.method, provider);
}

/**
 * Return the registered provider of this method
 * @param method - method name
 * @returns the registered provider of this method
 */
export function useSecondFactor(method: string): SecondFactorProvider | undefined {
  return useSecondFactors().get(method);
}

/**
 * Key binding a proof to an object: model identifier and primary key
 * @param owner - the object holding the MFA behavior
 * @returns the key
 */
function objectKey(owner: any): string {
  return `${owner.constructor.Metadata?.Identifier ?? owner.constructor.name}/${owner.getUUID()}`;
}

/**
 * Check a step-up proof returned by the `<Model>.Mfa.Verify` operation: signed, unexpired, issued for this object to
 * the current caller
 * @param proof - the proof
 * @param owner - the object holding the MFA behavior
 * @param attribute - MFA attribute that must have verified
 * @param maxAge - maximum age in seconds, when stricter than the proof lifetime
 * @returns the method that verified, undefined when the proof is not valid for this object and caller
 */
export async function verifyMfaProof(
  proof: string,
  owner: any,
  attribute: string,
  maxAge?: number
): Promise<string | undefined> {
  let claims: any;
  try {
    claims = await useDynamicService<any>("CryptoService").jwtVerify(proof, { audience: MFA_PROOF_AUDIENCE });
  } catch {
    return undefined;
  }
  if (
    claims.obj !== objectKey(owner) ||
    claims.attribute !== attribute ||
    claims.sub !== useContext().getCurrentUserId()
  ) {
    return undefined;
  }
  if (maxAge !== undefined && Date.now() / 1000 - claims.iat > maxAge) {
    return undefined;
  }
  return claims.amr[0];
}

/** Policy for a single MFA attribute. */
export class MfaParameters extends Parameters {
  /** Whether this attribute completes login or protects a model operation. */
  purpose: "login" | "step-up" = "step-up";
  /** Allowed factor methods. Omit to accept all registered methods. */
  methods?: string[];
  /** Recovery codes issued by this attribute; 0 disables them. @minimum 0 */
  recoveryCodes?: number;
  /** Verification proof lifetime in seconds. @minimum 1 */
  verificationMaxAge: number = MFA_PROOF_TTL;
  /** Maximum primary authentication age for login enrollment, seconds; 0 disables it. @minimum 0 */
  reauthMaxAge: number = 300;
}

/**
 * Multi-Factor Authentication behavior: second factors and recovery codes of the model holding it.
 *
 * Actions are exposed as `<Model>.<Attribute>.<Action>`. The configured login attribute also completes
 * authentication. Other attributes use the model `canAct(context, "<attribute>.<action>")` policy.
 * Verification records the operation in the session and returns a proof bound to the owner and attribute.
 *
 * Attempts are counted atomically on the owner: a model holding the behavior declares them, as User does,
 * `_mfaAttempts: number = 0` and `_lastMfaAttemptAt?: number`. A user model also declares
 * `_mfaVerifiedAttempts: number = 0` and `_lastMfaVerifiedAttemptAt?: number`: see {@link MFA.counter}.
 * @WebdaBehavior Webda/MFA
 */
export class MFA {
  /**
   * Parameters
   */
  static Parameters = MfaParameters;

  /**
   * Resolve the policy of this model attribute; detached credentials use defaults.
   * @returns typed MFA configuration
   */
  getParameters(): MfaParameters {
    const owner = this.getOwner();
    return owner
      ? useBehaviorParameters(owner.constructor, (this as any).parent.attribute, this.constructor as typeof MFA)
      : new MfaParameters();
  }

  /** State of each configured second-factor method */
  factors: { [method: string]: FactorEntry } = {};

  /**
   * SHA-256 hashes of unused recovery codes, never output
   * @critical
   */
  __recoveryCodes?: string[];

  /**
   * Changed by every write: a code is used once, and a request never writes over the factors another one changed
   * @serverOnly
   */
  __revision?: string;

  /**
   * Create a new MFA instance
   * @param data - initial or stored data
   */
  constructor(data?: any) {
    if (data) {
      assignAll(this, data);
    }
    this.bindEncryptedFields();
  }

  /**
   * Take stored data, or the attributes of another MFA: what hydrates this behavior on its owner
   *
   * The data of the factors are EncryptedField at once: left as stored, their ciphertext would be part of every
   * copy and of the JSON form of the owner until something reads the factor.
   * @param source - stored data or another MFA
   * @returns this
   */
  [ASSIGN_ALL](source: unknown): this {
    assignAll(this, source);
    // The entries of the source are left as given, and a factor without data is not given one: nothing is added to
    // what is stored
    this.factors = Object.fromEntries(
      Object.entries(this.factors ?? {}).map(([method, entry]) => [
        method,
        entry?.data === undefined ? entry : this.encryptedData({ ...entry }, method)
      ])
    );
    return this;
  }

  /**
   * Make the data of every factor an EncryptedField bound to the owner: the stored factors are plain objects
   *
   * `webda crypto reencrypt` calls it on the behaviors that hold encrypted fields.
   */
  bindEncryptedFields(): void {
    this.factors ??= {};
    for (const [method, entry] of Object.entries(this.factors)) {
      if (entry) {
        this.encryptedData(entry, method);
      }
    }
  }

  /**
   * Make a factor entry data an EncryptedField, keeping the stored ciphertext of a raw record, bound to the
   * owner of this MFA and to the factor
   * @param entry - factor entry
   * @param method - factor method name
   * @returns the entry
   */
  private encryptedData<T>(entry: FactorEntry<T>, method: string): FactorEntry<T> {
    if (!(entry.data instanceof EncryptedField)) {
      entry.data = assignAll(new EncryptedField<T>(), entry.data);
    }
    entry.data.bind(() => {
      const parent = (this as any).parent;
      return parent?.instance && parent.attribute
        ? { instance: parent.instance, path: `${parent.attribute}.factors.${method}.data` }
        : undefined;
    });
    return entry;
  }

  /**
   * Owning model (set by behavior hydration)
   * @returns the owner or undefined when detached
   */
  protected getOwner(): any {
    const owner = (this as any).parent?.instance;
    // The editable form records what is changed on the owner
    return owner && forUpdate(owner);
  }

  /**
   * Return the owner, refusing a detached behavior
   * @returns the owner, refusing a detached behavior
   */
  private requireOwner(): any {
    const owner = this.getOwner();
    if (!owner) {
      throw new WebdaError.BadRequest("MFA is not attached to a model");
    }
    return owner;
  }

  /**
   * Return the registered provider of this method
   * @param method - method name
   * @returns the registered provider of this method
   */
  private static provider(method: string): SecondFactorProvider {
    const provider = useSecondFactor(method);
    if (!provider) {
      throw new MfaNotEnabled(`Unknown second factor method ${method}`);
    }
    return provider;
  }

  /**
   * Get or create a factor entry, ensuring its data is an EncryptedField
   * @param method - factor method name (e.g. "totp")
   * @returns factor entry
   */
  getFactor<T = any>(method: string): FactorEntry<T> {
    this.factors[method] ??= { data: new EncryptedField<T>() };
    return this.encryptedData(this.factors[method], method);
  }

  /**
   * Remove a factor method
   * @param method - factor method name
   */
  clearFactor(method: string): void {
    delete this.factors[method];
  }

  /**
   * Remove every factor and recovery code (does not save the owner): the credentials of an account whose holder
   * never proved the identity it was created for. The next save of the owner always writes it, whatever was enrolled
   * since the owner was read
   */
  reset(): void {
    this.factors = {};
    this.__recoveryCodes = undefined;
    this.__revision = crypto.randomUUID();
  }

  /**
   * Encrypted TOTP secret field
   * @returns the encrypted TOTP field
   * @SchemaIgnore
   */
  get totp(): EncryptedField<TotpSecret> {
    return this.getFactor<TotpSecret>("totp").data;
  }

  /**
   * Timestamp when TOTP was enabled
   * @returns enabled timestamp or undefined
   */
  get totpEnabledAt(): number | undefined {
    return this.factors.totp?.enabledAt;
  }

  /**
   * Set timestamp when TOTP was enabled
   * @param val - enabled timestamp
   */
  set totpEnabledAt(val: number | undefined) {
    this.getFactor("totp").enabledAt = val;
  }

  /**
   * Last accepted time step for TOTP
   * @returns last step number or undefined
   */
  get totpLastStep(): number | undefined {
    return this.factors.totp?.lastStep;
  }

  /**
   * Set last accepted time step for TOTP
   * @param val - last accepted step number
   */
  set totpLastStep(val: number | undefined) {
    this.getFactor("totp").lastStep = val;
  }

  /**
   * Check if MFA is enabled (or a specific method is enabled)
   * @param method - method name to check (optional)
   * @returns true if enabled
   */
  isEnabled(method?: string): boolean {
    if (method) {
      const allowed = this.getParameters().methods;
      return this.factors[method]?.enabledAt !== undefined && (!allowed || allowed.includes(method));
    }
    return this.methods().length > 0;
  }

  /**
   * Refuse an action when MFA, or a method, is not enabled
   * @param method - method name to check (optional)
   */
  private requireEnabled(method?: string): void {
    if (!this.isEnabled(method)) {
      throw new MfaNotEnabled();
    }
  }

  /**
   * List enabled second factor methods
   * @returns method names
   */
  methods(): string[] {
    const allowed = this.getParameters().methods;
    return Object.keys(this.factors).filter(
      m => this.factors[m]?.enabledAt !== undefined && (!allowed || allowed.includes(m))
    );
  }

  /**
   * Check whether it has recovery codes
   * @returns true if unused recovery codes are available
   */
  hasRecoveryCodes(): boolean {
    return Array.isArray(this.__recoveryCodes) && this.__recoveryCodes.length > 0;
  }

  /**
   * Verify a code against the confirmed or pending secret; enforces window + single use, does not save
   * @param code - submitted code
   * @param window - allowed time step drift (default 1)
   * @param now - optional timestamp in milliseconds (defaults to Date.now())
   * @returns true if verified and not replayed
   */
  async verifyTotp(code: string, window: number = 1, now?: number): Promise<boolean> {
    const totpData = await this.totp.get();
    if (!totpData?.secret) {
      return false;
    }
    const step = verifyTotp(totpData.secret, code, {
      algorithm: totpData.algorithm,
      digits: totpData.digits,
      period: totpData.period,
      window,
      now
    });
    if (step === undefined) {
      return false;
    }
    if (this.totpLastStep !== undefined && step <= this.totpLastStep) {
      return false;
    }
    this.totpLastStep = step;
    this.getFactor("totp").lastUsed = Date.now();
    return true;
  }

  /**
   * Consume a recovery code (constant-time compare with each stored digest), does not save
   * @param code - raw recovery code submitted by user
   * @returns true if valid and consumed
   */
  consumeRecoveryCode(code: string): boolean {
    if (!this.hasRecoveryCodes() || typeof code !== "string" || !code.trim()) {
      return false;
    }
    const codes = this.__recoveryCodes!;
    const foundIndex = codes.findIndex(stored => matchesRecoveryCode(code, stored));

    if (foundIndex >= 0) {
      codes.splice(foundIndex, 1);
      return true;
    }
    return false;
  }

  /**
   * Strictest throttle of the given methods, as they share the owner attempts counter
   * @param methods - method names
   * @returns the throttle parameters
   */
  private static throttle(methods: string[]): ThrottleParameters {
    const params = methods.map(method => MFA.provider(method).throttle ?? {});
    return {
      failedBeforeDelay: Math.min(...params.map(p => p.failedBeforeDelay ?? 5)),
      lockout: Math.max(...params.map(p => p.lockout ?? 900000)),
      delay: Math.max(...params.map(p => p.delay ?? 1000))
    };
  }

  /**
   * Return the owner attributes counting the attempts of the caller
   *
   * The owner on a session that verified its second factor is counted apart: the attempts of whoever only has the
   * password do not delay him
   * @param owner - the object holding the behavior
   * @returns the attributes of the count and of its timestamp
   */
  private static counter(owner: any): { count: string; at: string } {
    const session: Session | undefined = useContext().getSession();
    return session?.mfa === "verified" &&
      session.userId === owner.getUUID() &&
      typeof owner._mfaVerifiedAttempts === "number"
      ? { count: "_mfaVerifiedAttempts", at: "_lastMfaVerifiedAttemptAt" }
      : { count: "_mfaAttempts", at: "_lastMfaAttemptAt" };
  }

  /**
   * Count an attempt on the owner then run its check: a throttled attempt is refused, a failed check throws
   * InvalidMfaCode. Every method shares the counter of the caller ({@link counter}), with the strictest throttle of the
   * enabled methods whatever the method checked
   * @param check - the code check
   * @param pending - method being confirmed, not enabled yet
   */
  private async attempt(check: () => Promise<boolean>, pending?: string): Promise<void> {
    const methods = pending ? [...this.methods(), pending] : this.methods();
    const owner = this.requireOwner();
    // An undeclared counter is not loaded with the owner: its attempts would never lock
    if (typeof owner._mfaAttempts !== "number") {
      throw new Error(`${objectKey(owner)} holds an MFA behavior without declaring _mfaAttempts and _lastMfaAttemptAt`);
    }
    const { count, at } = MFA.counter(owner);
    if (await countAttempt(owner.ref(), count, at, MFA.throttle(methods), owner)) {
      throw new Throttled();
    }
    if (!(await check())) {
      throw new InvalidMfaCode();
    }
  }

  /**
   * Save the owner, only if no other request wrote this attribute since it was read
   * @param extra - other attributes to set and write with it
   * @returns false when another request wrote it
   */
  private async write(extra: Record<string, unknown> = {}): Promise<boolean> {
    const owner = this.requireOwner();
    const before = Object.fromEntries(Object.keys(extra).map(name => [name, owner[name]]));
    Object.assign(owner, extra);
    // Counted in the store, not here: the value read may be the one to write
    const unmark = markChanged(owner, [(this as any).parent.attribute, ...Object.keys(extra)]);
    const written = await writeRevised(owner, (this as any).parent.attribute, this, (field, read) =>
      saveWhen(owner, field, read)
    ).catch(err => {
      Object.assign(owner, before);
      throw err;
    });
    if (!written) {
      Object.assign(owner, before);
      unmark();
    }
    return written;
  }

  /**
   * Write a pending factor or a new code: not tried again, as it may have been sent
   * @throws Conflict when another request changed the factors meanwhile
   */
  private async writePending(): Promise<void> {
    const sends = pendingSends.get(this) ?? [];
    pendingSends.delete(this);
    if (!(await this.write())) {
      throw new WebdaError.Conflict("The second factors changed meanwhile, try again");
    }
    for (const { send, undo } of sends) {
      try {
        await send();
      } catch (err) {
        if (undo) {
          await undo();
          // Another request may have written since: its factors stay
          await this.write();
        }
        throw err;
      }
    }
  }

  /**
   * Send a code once the factor data that records it is written. A provider calls it from `startEnrollment` or
   * `challenge` instead of sending the code itself: the write only succeeds for one of the requests that read the
   * factors together, so the others send nothing and a delay between two codes holds for simultaneous requests.
   * @param send - sends the code
   * @param undo - restores the factor data when `send` fails; it is then written again, so that a code that was
   * not sent does not count as sent
   */
  sendOnceWritten(send: () => Promise<unknown>, undo?: () => unknown): void {
    pendingSends.set(this, [...(pendingSends.get(this) ?? []), { send, undo }]);
  }

  /**
   * Use a code once: check it, apply a change, and write both with the attempts of the caller cleared
   *
   * When another request wrote the factors since they were read, they are read and the code is checked again: of
   * the requests sending the same code together, one succeeds and the others are refused like for a wrong code.
   * @param ready - refuses the action in the current state of the factors
   * @param check - the code check
   * @param change - what the code allows
   * @param pending - method being confirmed, not enabled yet
   */
  private async useCode(
    ready: () => void,
    check: () => Promise<boolean>,
    change: () => void = () => {},
    pending?: string
  ): Promise<void> {
    ready();
    await this.attempt(check, pending);
    const { count } = MFA.counter(this.requireOwner());
    for (let conflicts = 0; ; conflicts++) {
      change();
      if (await this.write({ [count]: 0 })) {
        return;
      }
      if (conflicts === MAX_CONFLICTS) {
        throw new InvalidMfaCode();
      }
      const { instance, attribute } = (this as any).parent;
      const { factors, __recoveryCodes, __revision } = (await runAsSystem(() => instance.ref().get()))[attribute];
      this[ASSIGN_ALL]({ factors, __recoveryCodes, __revision });
      ready();
      if (!(await check())) {
        throw new InvalidMfaCode();
      }
    }
  }

  /**
   * Check a code against factors, then as a recovery code
   * @param code - submitted code
   * @param methods - factors to check the code with
   * @param withRecovery - whether a recovery code is accepted
   * @returns the method that accepted the code, undefined when none did
   */
  private async checkFactors(code: string, methods: string[], withRecovery: boolean): Promise<string | undefined> {
    for (const method of methods) {
      if (await MFA.provider(method).check(this, code)) {
        return method;
      }
    }
    return withRecovery && this.consumeRecoveryCode(code) ? "recovery" : undefined;
  }

  /**
   * Start the enrollment of a factor, pending until confirmed
   * @param method - method name
   * @param input - factor-specific enrollment input
   * @returns the enrollment data for the client (e.g. TOTP secret and URI)
   */
  async startEnrollment(method: string, input?: any): Promise<any> {
    if (this.getParameters().methods && !this.getParameters().methods!.includes(method)) {
      throw new MfaNotEnabled(`Method ${method} is not allowed on this MFA attribute`);
    }
    if (this.isEnabled(method)) {
      throw new MfaAlreadyEnabled();
    }
    const owner = this.requireOwner();
    // What a refused call left is not sent by this one
    pendingSends.delete(this);
    const result = await MFA.provider(method).startEnrollment(this, owner, input);
    await this.writePending();
    return result;
  }

  /**
   * Send a code for a pending or enabled factor, for methods delivering codes (e.g. SMS)
   * @param method - method name
   * @returns the challenge data for the client
   */
  async sendChallenge(method: string): Promise<any> {
    if (this.getParameters().methods && !this.getParameters().methods!.includes(method)) {
      throw new MfaNotEnabled(`Method ${method} is not allowed on this MFA attribute`);
    }
    const provider = MFA.provider(method);
    if (!provider.challenge) {
      throw new MfaNotEnabled(`Method ${method} does not send codes`);
    }
    if (!this.factors[method]) {
      throw new MfaNotEnabled();
    }
    const owner = this.requireOwner();
    pendingSends.delete(this);
    const result = await provider.challenge(this, owner);
    await this.writePending();
    return result;
  }

  /**
   * Enable a pending factor with a valid code. Recovery codes are issued with the first factor and cover every
   * factor: a factor added later keeps them and answers none
   * @param method - method name
   * @param code - code of the pending factor
   * @returns the recovery codes issued, empty when the existing ones are kept
   */
  async confirmFactor(method: string, code: string): Promise<{ recoveryCodes: string[] }> {
    const ready = () => {
      if (this.isEnabled(method)) {
        throw new MfaAlreadyEnabled();
      }
    };
    ready();
    const provider = MFA.provider(method);
    let recoveryCodes: string[] = [];
    await this.useCode(
      ready,
      () => provider.check(this, code),
      () => {
        this.getFactor(method).enabledAt = Date.now();
        recoveryCodes = [];
        const count = this.getParameters().recoveryCodes ?? provider.recoveryCodeCount ?? DEFAULT_RECOVERY_CODES;
        if (count > 0 && !this.hasRecoveryCodes()) {
          recoveryCodes = generateRecoveryCodes(count);
          this.__recoveryCodes = recoveryCodes.map(hashRecoveryCode);
        }
      },
      method
    );
    return { recoveryCodes };
  }

  /**
   * Check a code: against one factor, as a recovery code with method "recovery", or without method against every
   * enabled factor then the recovery codes
   * @param code - submitted code
   * @param method - method to check with
   * @returns the method that accepted the code
   */
  async verifyCode(code: string, method?: string): Promise<string> {
    const withRecovery = method === undefined || method === "recovery";
    let matched: string | undefined;
    await this.useCode(
      () => this.requireEnabled(withRecovery ? undefined : method),
      async () => {
        const factors = method === undefined ? this.methods() : withRecovery ? [] : [method];
        matched = await this.checkFactors(code, factors, withRecovery);
        return matched !== undefined;
      }
    );
    return matched!;
  }

  /**
   * Disable a factor with its code or a recovery code; the recovery codes go with the last factor
   * @param method - method name
   * @param code - code of this factor or a recovery code
   */
  async disableFactor(method: string, code: string): Promise<void> {
    await this.useCode(
      () => this.requireEnabled(method),
      async () => (await this.checkFactors(code, [method], true)) !== undefined,
      () => {
        this.clearFactor(method);
        if (!this.isEnabled()) {
          this.__recoveryCodes = undefined;
        }
      }
    );
  }

  /**
   * Replace the recovery codes, with the code of any enabled factor or a recovery code
   * @param code - verification code
   * @returns the new recovery codes
   */
  async regenerateRecoveryCodes(code: string): Promise<{ recoveryCodes: string[] }> {
    let recoveryCodes: string[] = [];
    await this.useCode(
      () => this.requireEnabled(),
      async () => (await this.checkFactors(code, this.methods(), true)) !== undefined,
      () => {
        const count =
          this.getParameters().recoveryCodes ??
          Math.max(...this.methods().map(m => MFA.provider(m).recoveryCodeCount ?? DEFAULT_RECOVERY_CODES));
        recoveryCodes = generateRecoveryCodes(count);
        this.__recoveryCodes = recoveryCodes.map(hashRecoveryCode);
      }
    );
    return { recoveryCodes };
  }

  /**
   * Identity of this attached behavior, derived from model metadata rather than client input.
   * @returns the owner, attribute and operation prefix
   */
  getScope(): { owner: any; attribute: string; prefix: string } {
    const owner = this.requireOwner();
    const attribute = (this as any).parent.attribute;
    const model = owner.constructor.Metadata.Identifier.split("/").pop();
    return { owner, attribute, prefix: `${model}.${operationIdSegment(attribute)}` };
  }

  /**
   * Apply the login lifecycle only to the configured attribute.
   * @param action - invoked action
   * @param method - factor method, when specified
   * @param next - behavior implementation
   * @returns the action result
   */
  private async act(action: MfaAction, method: string | undefined, next: () => Promise<any>): Promise<any> {
    const { owner, attribute } = this.getScope();
    const policy = useLoginMfa(owner.constructor.Metadata.Identifier, attribute);
    return policy ? policy.run(this, action, method, next) : next();
  }

  /**
   * Record successful verification under its server-derived operation name.
   * @param action - action that checked the code
   * @param method - method that accepted the code
   */
  private recordVerification(action: string, method: string): void {
    const { owner, prefix } = this.getScope();
    const session: Session = useContext().getSession();
    session.mfaVerifications = {
      ...session.mfaVerifications,
      [`${prefix}.${action}`]: { method, verifiedAt: Date.now(), owner: objectKey(owner) }
    };
  }

  /**
   * Start enrollment on this attribute.
   * @param method - provider method, e.g. "totp"
   * @param input - provider-specific enrollment input
   * @returns enrollment data
   */
  @Action({ rest: { method: "POST" } })
  async enroll(method: string, input?: any): Promise<any> {
    return this.act("enroll", method, () => this.startEnrollment(method, input));
  }

  /**
   * Confirm a pending factor.
   * @param method - provider method
   * @param code - factor code
   * @returns recovery codes and, for the login attribute, new tokens
   */
  @Action({ rest: { method: "POST" } })
  async confirm(method: string, code: string): Promise<any> {
    return this.act("confirm", method, async () => {
      const result = await this.confirmFactor(method, code);
      this.recordVerification("Confirm", method);
      return result;
    });
  }

  /**
   * Send a code for a factor delivering codes (e.g. SMS), before confirming or verifying it.
   * @param method - provider method, e.g. "sms"
   * @returns challenge data, e.g. the masked destination and the code lifetime
   */
  @Action({ rest: { method: "POST" } })
  async challenge(method: string): Promise<any> {
    return this.act("challenge", method, () => this.sendChallenge(method));
  }

  /**
   * Verify a factor and record its exact scope.
   * @param code - factor or recovery code
   * @param method - restrict verification to this method
   * @param action - operation that accepted the code
   * @returns signed proof
   */
  private async verifyProof(code: string, method: string | undefined, action: string): Promise<MfaProof> {
    const matched = await this.verifyCode(code, method);
    const { owner, attribute } = this.getScope();
    const expiresIn = this.getParameters().verificationMaxAge;
    const proof = await useDynamicService<any>("CryptoService").jwtSign(
      { sub: useContext().getSession().userId, obj: objectKey(owner), attribute, amr: [matched] },
      { audience: MFA_PROOF_AUDIENCE, expiresIn }
    );
    this.recordVerification(action, matched);
    return { method: matched, proof, expiresIn };
  }

  /**
   * Verify this attribute, completing login only when it is the configured login factor.
   * @param code - factor or recovery code
   * @param method - optional method restriction
   * @returns a proof and, when completing login, tokens
   */
  @Action({ rest: { method: "POST" } })
  async verify(code: string, method?: string): Promise<any> {
    return this.act("verify", method, () => this.verifyProof(code, method, "Verify"));
  }

  /**
   * Verify a recovery code for this attribute.
   * @param code - recovery code
   * @returns a proof and, when completing login, tokens
   */
  @Action({ rest: { method: "POST" } })
  async recover(code: string): Promise<any> {
    return this.act("recover", "recovery", () => this.verifyProof(code, "recovery", "Recover"));
  }

  /**
   * Disable a factor and remove session verification of this attribute.
   * @param method - provider method
   * @param code - factor or recovery code
   */
  @Action({ rest: { method: "POST" } })
  async disable(method: string, code: string): Promise<void> {
    await this.act("disable", method, async () => {
      await this.disableFactor(method, code);
      const { owner, prefix } = this.getScope();
      const session: Session = useContext().getSession();
      session.mfaVerifications = Object.fromEntries(
        Object.entries(session.mfaVerifications ?? {}).filter(
          ([operation, verified]) => !operation.startsWith(`${prefix}.`) || verified.owner !== objectKey(owner)
        )
      );
    });
  }

  /**
   * Replace recovery codes for this attribute.
   * @param code - factor or recovery code
   * @returns new recovery codes
   */
  @Action({ rest: { method: "POST" } })
  async recoveryCodes(code: string): Promise<{ recoveryCodes: string[] }> {
    return this.act("recoveryCodes", undefined, () => this.regenerateRecoveryCodes(code));
  }
}
