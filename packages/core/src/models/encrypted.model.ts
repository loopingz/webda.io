import { useDynamicService } from "../core/hooks.js";
import { runAsSystem } from "../contexts/execution.js";
import { useLog } from "../loggers/hooks.js";

/**
 * The CryptoService methods used by the encrypted fields
 */
interface FieldCrypto {
  /** Encrypt a value bound to a context */
  encrypt(data: any, context?: string): Promise<string>;
  /** Decrypt a value bound to one of the contexts, and encrypt it again when it should be */
  decryptField(token: string, contexts: (string | undefined)[]): Promise<{ value: any; encrypted?: string }>;
  /** Contexts of a field of a model instance */
  getFieldContexts(instance: any, path: string): (string | undefined)[];
}

/**
 * Where a field is in a record, for the fields that are not an attribute of a model
 */
const bindings = new WeakMap<object, () => { instance: any; path: string } | undefined>();

/**
 * Return the CryptoService
 * @returns the CryptoService
 * @throws Error when no CryptoService is available
 */
function crypto(): FieldCrypto {
  const service = useDynamicService<any>("CryptoService");
  if (!service) {
    throw new Error("Encrypted fields require the CryptoService");
  }
  return service;
}

/**
 * A model field encrypted at rest with the CryptoService
 *
 * Only the ciphertext is stored (`__ciphertext`, `@serverOnly`: it never reaches a public output). The value is
 * JSON-serialised and encrypted with a key derived from the current symmetric key (AES-256-GCM, random nonce), so
 * tampering is detected. The ciphertext is bound to the model, the key of the record and the attribute: copied
 * into another record or another attribute, it does not decrypt.
 *
 * Values encrypted before a key rotation still decrypt while the CryptoService keeps the old key. A value read
 * with an old key, in the format of a previous version, or not bound to its record (it was set before the record
 * had a key) is encrypted again, and saved when the field is an attribute of a stored model;
 * `webda crypto reencrypt` does it for the values nobody reads.
 *
 * ```typescript
 * class MyModel extends UuidModel {
 *   secret: EncryptedField<{ apiKey: string }>;
 * }
 * await model.secret.set({ apiKey: "..." });
 * await model.save();
 * const { apiKey } = await model.secret.get();
 * ```
 * @WebdaBehavior Webda/Encrypted
 */
export class EncryptedField<T = any> {
  /**
   * Encrypted value, never output
   * @serverOnly
   */
  __ciphertext?: string;

  /**
   * Check whether set
   * @returns true when a value is stored
   */
  isSet(): boolean {
    return typeof this.__ciphertext === "string" && this.__ciphertext.length > 0;
  }

  /**
   * Tell where the field is in a record, for a field that is not an attribute of a model: inside another behavior
   * @param resolver - returns the model instance and the path of the field in it, undefined when detached
   * @returns this for chaining
   */
  bind(resolver: () => { instance: any; path: string } | undefined): this {
    bindings.set(this, resolver);
    return this;
  }

  /**
   * What the value is bound to
   * @returns the contexts to decrypt with, the one to encrypt with first
   */
  protected getContexts(): (string | undefined)[] {
    const parent = (this as any).parent;
    const bound =
      bindings.get(this)?.() ??
      (parent?.instance && parent.attribute ? { instance: parent.instance, path: parent.attribute } : undefined);
    return bound ? crypto().getFieldContexts(bound.instance, bound.path) : [undefined];
  }

  /**
   * Encrypt and store a value (does not save the model); undefined clears it
   * @param value - value to store, JSON-serialisable
   */
  async set(value: T | undefined): Promise<void> {
    if (value === undefined) {
      this.clear();
      return;
    }
    this.__ciphertext = await crypto().encrypt(value, this.getContexts()[0]);
  }

  /**
   * Decrypt the stored value
   * @returns the value, undefined when none is stored
   * @throws Error when the ciphertext is invalid (tampered, encrypted with an unknown key, or the one of another
   * record or attribute)
   */
  async get(): Promise<T | undefined> {
    if (!this.isSet()) {
      return undefined;
    }
    const { value, encrypted } = await crypto().decryptField(this.__ciphertext, this.getContexts());
    if (encrypted) {
      await this.reencrypted(encrypted);
    }
    return value;
  }

  /**
   * Keep the value encrypted again, and save this attribute when the field belongs to a stored model
   *
   * The value was read: a failure to save it is logged, `webda crypto reencrypt` will find it.
   * @param encrypted - the value encrypted with the current key and bound to this field
   */
  protected async reencrypted(encrypted: string): Promise<void> {
    this.__ciphertext = encrypted;
    const parent = (this as any).parent;
    if (!parent?.instance || !parent.attribute) {
      return;
    }
    try {
      await runAsSystem(() => parent.instance.ref().patch({ [parent.attribute]: { __ciphertext: encrypted } }));
    } catch (err) {
      useLog("DEBUG", `Encrypted field ${parent.attribute} re-encrypted but not saved: ${err?.message}`);
    }
  }

  /**
   * Remove the stored value (does not save the model)
   */
  clear(): void {
    this.__ciphertext = undefined;
  }
}
