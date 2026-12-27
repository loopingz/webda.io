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
 * keeps the old key. A value read with an old key is encrypted again with the current one, and saved when the field
 * is an attribute of a stored model; `webda crypto reencrypt` does it for the values nobody reads.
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
    const value = await service.decrypt(this.__ciphertext);
    if (service.needsReencryption(this.__ciphertext)) {
      await this.reencrypt(value);
    }
    return value;
  }

  /**
   * Encrypt the value again with the current key, and save this attribute when the field belongs to a stored model
   *
   * The value was read: a failure to save it is logged, `webda crypto reencrypt` will find it.
   * @param value - the decrypted value
   */
  protected async reencrypt(value: T): Promise<void> {
    this.__ciphertext = await crypto().encrypt(value);
    const parent = (this as any).parent;
    if (!parent?.instance || !parent.attribute) {
      return;
    }
    try {
      await runAsSystem(() => parent.instance.ref().patch({ [parent.attribute]: { __ciphertext: this.__ciphertext } }));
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
