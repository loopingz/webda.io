import { KeyManagementServiceClient } from "@google-cloud/kms";
import { CryptoService, Service, ServiceParameters } from "@webda/core";

/** Valid pattern for a GCP KMS resource path segment (project, location, keyRing, cryptoKey). */
const KMS_SEGMENT = /^[A-Za-z0-9_-]+$/;
/** Valid full GCP KMS CryptoKey resource name. */
const KMS_KEY_PATTERN =
  /^projects\/[A-Za-z0-9_-]+\/locations\/[A-Za-z0-9_-]+\/keyRings\/[A-Za-z0-9_-]+\/cryptoKeys\/[A-Za-z0-9_-]+$/;

/** Shared client for the module-level CryptoService encrypter, lazily instantiated. */
let sharedClient: KeyManagementServiceClient | undefined;

/**
 * Return the shared GCP KMS client for the module-level encrypter
 * @returns the shared KMS client
 */
function getSharedClient(): KeyManagementServiceClient {
  sharedClient ??= new KeyManagementServiceClient();
  return sharedClient;
}

/**
 * Validate a GCP KMS key resource name and return its four path segments
 * @param key - full KMS resource name
 * @returns the validated segments `[project, location, keyRing, cryptoKey]`
 */
function parseKmsKey(key?: string): [string, string, string, string] {
  if (!key || !KMS_KEY_PATTERN.test(key)) {
    throw new Error(
      "A GCP KMS key 'projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>' is required, set WEBDA_GCP_KMS_KEY"
    );
  }
  const parts = key.split("/");
  return [parts[1], parts[3], parts[5], parts[7]];
}

/**
 * Parse and validate an encrypted KMS payload and enforce key pinning if expected keys are configured
 * @param data - `<base64(project:location:keyRing:cryptoKey)>:<base64(ciphertext)>`
 * @param allowedKeys - optional allowlist of full KMS key resource names
 * @returns the validated key resource name and ciphertext buffer
 */
function parseEncryptedPayload(data: string, allowedKeys?: string[]): { name: string; ciphertext: Buffer } {
  const sep = data.indexOf(":");
  if (sep <= 0 || sep === data.length - 1) {
    throw new Error("Invalid KMS encryption");
  }
  const info = data.substring(0, sep);
  const infos = Buffer.from(info, "base64").toString().split(":");
  if (infos.length !== 4 || !infos.every(seg => KMS_SEGMENT.test(seg))) {
    throw new Error("Invalid KMS encryption");
  }
  const name = `projects/${infos[0]}/locations/${infos[1]}/keyRings/${infos[2]}/cryptoKeys/${infos[3]}`;
  if (allowedKeys && allowedKeys.length > 0 && !allowedKeys.includes(name)) {
    throw new Error("KMS ciphertext key is not in the allowed keys");
  }
  return { name, ciphertext: Buffer.from(data.substring(sep + 1), "base64") };
}

/**
 * Encrypt plaintext with a given KMS client
 * @param client - KMS client
 * @param data - plaintext string
 * @param key - full KMS key name
 * @param aad - optional additional authenticated data
 * @returns encoded `<base64(keyParts)>:<base64(ciphertext)>`
 */
async function kmsEncrypt(
  client: KeyManagementServiceClient,
  data: string,
  key?: string,
  aad?: string | Buffer
): Promise<string> {
  const effectiveKey = key ?? process.env.WEBDA_GCP_KMS_KEY;
  const infos = parseKmsKey(effectiveKey);
  const request: { name: string; plaintext: Buffer; additionalAuthenticatedData?: Buffer } = {
    name: effectiveKey!,
    plaintext: Buffer.from(data)
  };
  if (aad !== undefined) {
    request.additionalAuthenticatedData = Buffer.isBuffer(aad) ? aad : Buffer.from(aad);
  }
  const [result] = await client.encrypt(request);
  if (!result.ciphertext) throw new Error("GCP KMS returned no ciphertext");
  return Buffer.from(infos.join(":")).toString("base64") + ":" + Buffer.from(result.ciphertext).toString("base64");
}

/**
 * Decrypt ciphertext with a given KMS client, enforcing optional key pinning and AAD
 * @param client - KMS client
 * @param data - encoded ciphertext payload
 * @param allowedKeys - optional allowlist of permitted KMS keys
 * @param aad - optional additional authenticated data
 * @returns decrypted plaintext string
 */
async function kmsDecrypt(
  client: KeyManagementServiceClient,
  data: string,
  allowedKeys?: string[],
  aad?: string | Buffer
): Promise<string> {
  const { name, ciphertext } = parseEncryptedPayload(data, allowedKeys);
  const request: { name: string; ciphertext: Buffer; additionalAuthenticatedData?: Buffer } = {
    name,
    ciphertext
  };
  if (aad !== undefined) {
    request.additionalAuthenticatedData = Buffer.isBuffer(aad) ? aad : Buffer.from(aad);
  }
  const [result] = await client.decrypt(request);
  // plaintext is a Uint8Array (or a string): always return a string
  return Buffer.from(<any>result.plaintext).toString();
}

/**
 * Encrypter for GCP KMS
 */
export const gcpEncrypter = {
  encrypt: async (data: string, key?: string): Promise<string> => {
    return kmsEncrypt(getSharedClient(), data, key);
  },
  decrypt: async (data: string): Promise<string> => {
    const pinned = process.env.WEBDA_GCP_KMS_KEY ? [process.env.WEBDA_GCP_KMS_KEY] : undefined;
    return kmsDecrypt(getSharedClient(), data, pinned);
  }
};

/**
 * Register the encrypter
 */
CryptoService.registerEncrypter("gcp", gcpEncrypter);

/**
 * Parameters for the KMS Service
 */
export class KMSServiceParameters extends ServiceParameters {
  /**
   * Encryption key to use by default (falls back to the `WEBDA_GCP_KMS_KEY` environment variable)
   */
  defaultKey?: string;
  /**
   * Additional KMS key resource names permitted during {@link GCPKMSService.decrypt} (for key rotation).
   * When `defaultKey` or `allowedKeys` is configured, ciphertexts targeting any other key are rejected.
   */
  allowedKeys?: string[];

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.defaultKey ??= process.env.WEBDA_GCP_KMS_KEY;
    return this;
  }
}

/**
 * Expose KMS Service
 *
 * @WebdaModda GoogleCloudKMS
 */
export class GCPKMSService<T extends KMSServiceParameters = KMSServiceParameters> extends Service<T> {
  /**
   * Reusable KMS client closed on {@link stop}
   */
  protected client?: KeyManagementServiceClient;

  /**
   * Lazily return the service's KMS client
   * @returns the KMS client
   */
  protected getClient(): KeyManagementServiceClient {
    this.client ??= new KeyManagementServiceClient();
    return this.client;
  }

  /**
   * Return the allowed KMS keys for decryption (if pinned)
   * @returns list of permitted key names, or undefined if unpinned
   */
  protected getAllowedKeys(): string[] | undefined {
    const keys = [
      ...(this.parameters.defaultKey ? [this.parameters.defaultKey] : []),
      ...(this.parameters.allowedKeys ?? [])
    ];
    return keys.length > 0 ? keys : undefined;
  }

  /**
   * Close the underlying gRPC client when the service stops
   * @override
   */
  async stop(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (client) {
      await client.close();
    }
    await super.stop();
  }

  /**
   * Encrypt a data with GCP KMS given key or defaultKey
   * @param data - the data to encrypt
   * @param key - the KMS key name, defaults to `defaultKey`
   * @param aad - optional additional authenticated data bound to the ciphertext
   * @returns the encrypted data prefixed with the key information
   */
  encrypt(data: string, key?: string, aad?: string | Buffer): Promise<string> {
    return kmsEncrypt(this.getClient(), data, key || this.parameters.defaultKey, aad);
  }

  /**
   * Decrypt a data previously encrypted with this service
   * @param data - the data returned by {@link encrypt}
   * @param aad - optional additional authenticated data bound to the ciphertext
   * @returns the decrypted data
   */
  decrypt(data: string, aad?: string | Buffer): Promise<string> {
    return kmsDecrypt(this.getClient(), data, this.getAllowedKeys(), aad);
  }
}
