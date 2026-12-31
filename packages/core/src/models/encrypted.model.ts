import { useDynamicService } from "../core/hooks.js";
import { runAsSystem } from "../contexts/execution.js";
import { useLog } from "../loggers/hooks.js";

/**
 * The CryptoService methods used by the encrypted fields
 */
interface FieldCrypto {
  /** Encrypt a value bound to a context */
  encrypt(data: any, context?: string): Promise<string>;
  /** Decrypt a value bound to one of the contexts, and tell whether to encrypt it again bound to the first one */
  decryptField(token: string, contexts: (string | undefined)[]): Promise<{ value: any; rekey: boolean }>;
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
 * Only the ciphertext is stored (`__ciphertext`, `@critical`: it is never part of what is serialized, outside of a store). The value is
 * JSON-serialised and encrypted with a key derived from the current symmetric key (AES-256-GCM, random nonce), so
 * tampering is detected. The ciphertext is bound to the model, the key of the record and the attribute: copied
 * into another record or another attribute, it does not decrypt.
 *
 * Values encrypted before a key rotation still decrypt while the CryptoService keeps the old key. A value read
 * with an old key is encrypted again, and replaced in the store when the field is an attribute of a stored model, only
 * if it still holds the value read: a newer value is never overwritten. A read changes nothing else: a value in the
 * format of a previous version, bound to a former name of the model, or not bound to its record (it was set before the
 * record had a key) stays as it is until it is set again or `webda crypto reencrypt` runs, which also encrypts the
 * values nobody reads.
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
   * @critical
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
   * What the value is bound to, also asked by `webda crypto reencrypt`
   * @returns the contexts to decrypt with, the one to encrypt with first
   */
  getContexts(): (string | undefined)[] {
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
    if (!this.isSet() || !this.__ciphertext) {
      return undefined;
    }
    const read = this.__ciphertext;
    const contexts = this.getContexts();
    const { value, rekey } = await crypto().decryptField(read, contexts);
    // Another change of the stored form could hide the value from the version of the application deployed before
    if (rekey) {
      await this.reencrypt(read, value, contexts[0]);
    }
    return value;
  }

  /**
   * Encrypt the value read again with the current key, and replace it in the store when the field belongs to a model
   *
   * Nothing changes, in the store or here, when the value is not the one read anymore or when the store cannot
   * replace it atomically. The value was read: a failure is only logged, `webda crypto reencrypt` will find it.
   * @param read - the encrypted value read
   * @param value - the decrypted value
   * @param context - what to bind the value to
   */
  protected async reencrypt(read: string, value: T, context?: string): Promise<void> {
    const parent = (this as any).parent;
    try {
      const encrypted = await crypto().encrypt(value, context);
      if (parent?.instance && parent.attribute) {
        const { instance, attribute } = parent;
        const replaced = await runAsSystem(() =>
          instance
            .getRepository()
            .compareAndSet?.(instance.getPrimaryKey(), [attribute, "__ciphertext"], read, encrypted)
        );
        if (!replaced) {
          return;
        }
      }
      if (this.__ciphertext === read) {
        this.__ciphertext = encrypted;
      }
    } catch (err: any) {
      useLog("DEBUG", `Encrypted field not re-encrypted: ${err?.message}`);
    }
  }

  /**
   * Remove the stored value (does not save the model)
   */
  clear(): void {
    this.__ciphertext = undefined;
  }
}
