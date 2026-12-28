import { useDynamicService } from "../core/hooks.js";
import { runAsSystem } from "../contexts/execution.js";
import { useLog } from "../loggers/hooks.js";

/**
 * Return the CryptoService
 * @returns the CryptoService
 * @throws Error when no CryptoService is available
 */
function crypto(): {
  encrypt(data: any): Promise<string>;
  decrypt(token: string): Promise<any>;
  needsReencryption(token: string): boolean;
} {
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
 * JSON-serialised, encrypted with the current symmetric key (AES, with a random IV) and wrapped in a JWT signed with
 * that key, so tampering is detected; values encrypted before a key rotation still decrypt while the CryptoService
 * keeps the old key. A value read with an old key is encrypted again with the current one, and replaced in the store
 * when the field is an attribute of a stored model, only if it still holds the value read: a newer value is never
 * overwritten. `webda crypto reencrypt` does it for the values nobody reads.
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
   * Encrypted value (a JWT wrapping the AES ciphertext), never output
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
   * Encrypt and store a value (does not save the model); undefined clears it
   * @param value - value to store, JSON-serialisable
   */
  async set(value: T | undefined): Promise<void> {
    if (value === undefined) {
      this.clear();
      return;
    }
    this.__ciphertext = await crypto().encrypt(value);
  }

  /**
   * Decrypt the stored value
   * @returns the value, undefined when none is stored
   * @throws Error when the ciphertext is invalid (tampered, or encrypted with an unknown key)
   */
  async get(): Promise<T | undefined> {
    if (!this.isSet()) {
      return undefined;
    }
    const service = crypto();
    const read = this.__ciphertext;
    const value = await service.decrypt(read);
    if (service.needsReencryption(read)) {
      await this.reencrypt(read, value);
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
   */
  protected async reencrypt(read: string, value: T): Promise<void> {
    const parent = (this as any).parent;
    try {
      const encrypted = await crypto().encrypt(value);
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
    } catch (err) {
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
