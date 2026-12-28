import * as crypto from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { open, rename, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { createGunzip, createGzip, gunzipSync } from "node:zlib";
import { Store, StoreParameters } from "./store.js";
import { EventRepository, MemoryRepository, TypeIndexedMap, type ModelClass, type Repository } from "@webda/models";
import { InstanceCache } from "../cache/cache.js";
import { useModelMetadata } from "../core/hooks.js";
import * as WebdaError from "../errors/errors.js";
import { Command } from "../services/command.js";
import type { MigratableStore } from "./capability.js";
import { mapRawPage, mapRawPatch, type RawPage, type RawPatch, type RawTable } from "./migration.js";

/**
 * Storage map interface
 */
export interface StorageMap {
  [key: string]: string;
}

/**
 * Memory store
 */
export class MemoryStoreParameters extends StoreParameters {
  /**
   * Persist the data in a file
   */
  persistence?: {
    /**
     * File path to save to
     */
    path: string;
    /**
     * Encryption key for AES encryption
     */
    key?: string;
    /**
     * Environment variable holding the encryption key, read when the store starts
     *
     * It replaces `key`, and the store does not start if the variable is unset. `webda package` sets it to
     * `WEBDA_REGISTRY_KEY` on the default Registry, whose unpacked key is the id of the packaging machine.
     */
    keyEnv?: string;
    /**
     * By default only save once every 1s if modified
     *
     * @default 1000
     */
    delay?: number;
    /**
     * cipher to use
     */
    cipher?: string;
    /**
     * Compression level to use
     * @default 9
     * @max 9
     * @min 0
     */
    compressionLevel?: number;
  };

  /**
   * Load parameters with persistence defaults and force noCache for memory stores
   * @param params - the service parameters
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    if (this.persistence) {
      this.persistence.delay ??= 1000;
      this.persistence.cipher ??= "aes-256-ctr";
      this.persistence.compressionLevel ??= 9;
    }
    // Memory store cannot be cached
    this.noCache = true;
    return this;
  }
}

/** First bytes of a persistence file, followed by its JSON header and a line feed */
const PERSISTENCE_MAGIC = "WEBDA-MEMORY-STORE/2 ";
/** Longest header read */
const PERSISTENCE_HEADER_MAX = 4096;
/** Size of the authentication code ending an encrypted file */
const PERSISTENCE_MAC_SIZE = 32;

/**
 * Header of a persistence file
 */
interface PersistenceHeader {
  /** The records are compressed */
  gzip: boolean;
  /** Cipher of an encrypted file */
  cipher?: string;
  /** Initialization vector of the cipher, hexadecimal */
  iv?: string;
  /** Salt of the key derivation, hexadecimal */
  salt?: string;
}

/**
 * Encode one entry as a line of the persistence file
 *
 * The key is written as a JSON string, so no character of a key can end the line or the field. The stored value is
 * the JSON text of the object, which holds no raw line feed, and is written as is; any other value is written as a
 * JSON string after a second tab.
 * @param key - the storage key
 * @param value - the stored value
 * @returns the line, with its line feed
 */
export function encodePersistedEntry(key: string, value: unknown): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
  if (text.includes("\n") || text.startsWith("\t")) {
    return `${JSON.stringify(key)}\t\t${JSON.stringify(text)}\n`;
  }
  return `${JSON.stringify(key)}\t${text}\n`;
}

/**
 * Decode a line written by {@link encodePersistedEntry}
 * @param line - the line, without its line feed
 * @returns the key and the stored value
 * @throws Error when the line is not an entry
 */
export function decodePersistedEntry(line: string): [string, string] {
  const tab = line.indexOf("\t");
  let key: unknown;
  let value: unknown;
  try {
    key = JSON.parse(line.substring(0, tab));
    value = line[tab + 1] === "\t" ? JSON.parse(line.substring(tab + 2)) : line.substring(tab + 1);
  } catch {
    // Reported below
  }
  if (typeof key !== "string" || typeof value !== "string") {
    throw new Error("malformed entry");
  }
  return [key, value];
}

/** Readable stream of the entries of a storage map, ended by their count */
class PersistenceWriter extends Readable {
  /**
   * Keys to write
   */
  private keys: string[];
  /**
   * Next key
   */
  private index: number = 0;
  /**
   * Entries written
   */
  private count: number = 0;

  /** Create a new PersistenceWriter
   * @param storage - the storage map to write
   */
  constructor(protected storage: Map<string, string>) {
    super();
    this.keys = [...storage.keys()];
  }

  /** Push the next entry, then the count and the end of the stream */
  _read() {
    while (this.index < this.keys.length) {
      const key = this.keys[this.index++];
      const value = this.storage.get(key);
      // Deleted since the stream started
      if (value === undefined) {
        continue;
      }
      this.count++;
      this.push(encodePersistedEntry(key, value));
      return;
    }
    this.push(`=${this.count}\n`);
    this.push(null);
  }
}

/** Writable stream reading the entries written by {@link PersistenceWriter} into a Map */
class PersistenceReader extends Writable {
  /**
   * Decoder of the bytes: a character may span two chunks
   */
  private decoder = new StringDecoder("utf8");
  /**
   * Start of the line the next chunk continues
   */
  private current: string = "";
  /**
   * Count read from the last line
   */
  private count?: number;

  /** Create a new PersistenceReader
   * @param data - the map to fill
   */
  constructor(protected data: Map<string, string>) {
    super();
  }

  /**
   * Read the complete lines of a chunk
   * @param chunk - the data chunk
   * @param _encoding - unused
   * @param callback - the callback function
   */
  _write(chunk: any, _encoding: BufferEncoding, callback: (error?: Error) => void): void {
    const lines = (this.current + this.decoder.write(chunk)).split("\n");
    this.current = lines.pop();
    try {
      for (const line of lines) {
        if (this.count !== undefined) {
          throw new Error("data after the end");
        }
        if (line.startsWith("=")) {
          this.count = Number(line.substring(1));
        } else {
          this.data.set(...decodePersistedEntry(line));
        }
      }
    } catch (err) {
      callback(err);
      return;
    }
    callback();
  }

  /**
   * Check the file was read to its end
   * @param callback - the callback function
   */
  _final(callback: (error?: Error) => void): void {
    if (this.current !== "" || this.count !== this.data.size) {
      callback(new Error("truncated"));
      return;
    }
    callback();
  }
}

/** Transform stream ending the bytes it lets through with their authentication code */
class AuthenticationTrailer extends Transform {
  /** Create a new AuthenticationTrailer
   * @param hmac - the authentication code, already fed with what precedes the stream
   */
  constructor(protected hmac: crypto.Hmac) {
    super();
  }

  /**
   * Let a chunk through and add it to the authentication code
   * @param chunk - the data chunk
   * @param _encoding - unused
   * @param callback - the callback function
   */
  _transform(chunk: any, _encoding: BufferEncoding, callback: (error: Error | null, data: any) => void): void {
    this.hmac.update(chunk);
    callback(null, chunk);
  }

  /**
   * End the stream with the authentication code
   * @param callback - the callback function
   */
  _flush(callback: (error: Error | null, data: any) => void): void {
    callback(null, this.hmac.digest());
  }
}

/**
 * Read the entries of a file written before the current format: a JSON object of the entries, or one
 * `key<tab>value` line per entry
 *
 * That format did not escape its keys, so a line without a tab is the fragment of a key holding a line feed: it is
 * counted and left out.
 * @param content - the file content, decrypted and uncompressed
 * @param data - the map to fill
 * @returns the number of lines left out
 */
export function readLegacyPersistence(content: string, data: Map<string, string>): number {
  if (content.startsWith("{")) {
    for (const [key, value] of Object.entries(JSON.parse(content))) {
      data.set(key, value as string);
    }
    return 0;
  }
  let skipped = 0;
  for (const line of content.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab > 0) {
      data.set(line.substring(0, tab), line.substring(tab + 1));
    } else if (line !== "") {
      skipped++;
    }
  }
  return skipped;
}

/**
 * Storage map that triggers persistence on every write
 *
 * Indexed by stored type: a query of one model never parses the documents of the other models of the store.
 */
class MemoryModelMap extends TypeIndexedMap {
  /**
   * Persistence
   */
  persistence: () => void;
  /**
   * Set a value and trigger persistence callback
   * @param key - the key
   * @param object - the target object
   * @returns the result
   */
  set(key: string, object: string) {
    super.set(key, object);
    this.persistence?.();
    return this;
  }
}

/**
 * Store in Memory
 *
 * @category CoreServices
 * @WebdaModda
 */
export class MemoryStore<K extends MemoryStoreParameters = MemoryStoreParameters>
  extends Store<K>
  implements MigratableStore
{
  /**
   * Inmemory storage
   */
  storage: MemoryModelMap = new MemoryModelMap();
  /**
   * Persistence timeout id
   */
  private persistenceTimeout;
  /**
   * Current persistence
   */
  persistencePromise = null;
  /**
   * Secret the persistence file is encrypted with, undefined for a plain file
   */
  private secret?: string;
  /**
   * Salt of the key derivation: the one of the loaded file, else drawn at the first save
   */
  private salt?: Buffer;
  /**
   * Encryption and authentication keys derived from the secret and the salt
   */
  private derived?: Promise<{ salt: Buffer; encryption: Buffer; authentication: Buffer }>;

  /**
   * Derive the encryption and authentication keys of a file
   * @param salt - the salt of the file
   * @returns the keys
   */
  private deriveKeys(salt: Buffer): Promise<{ salt: Buffer; encryption: Buffer; authentication: Buffer }> {
    if (!this.derived || !this.salt?.equals(salt)) {
      this.salt = salt;
      this.derived = (promisify(crypto.scrypt) as (secret: string, salt: Buffer, length: number) => Promise<Buffer>)(
        this.secret,
        salt,
        64
      ).then(keys => ({ salt, encryption: keys.subarray(0, 32), authentication: keys.subarray(32) }));
    }
    return this.derived;
  }

  /**
   * Persist inmemory storage to file
   *
   * Called every this.parameters.persistence.delay ms
   *
   * The file starts with a header line, followed by one line per entry (see {@link encodePersistedEntry}),
   * compressed and encrypted as configured. An encrypted file ends with an authentication code of everything before
   * it. The file is only readable by its owner.
   *
   * We use stream to avoid consuming high memory
   * The objects are already in memory the JSON.parse/stringify would duplicate memory
   */
  async persist() {
    if (this.persistenceTimeout) {
      clearTimeout(this.persistenceTimeout);
      this.persistenceTimeout = null;
    }
    const { cipher, compressionLevel, path: targetPath } = this.parameters.persistence;
    const header: PersistenceHeader = { gzip: compressionLevel > 0 };
    const stages: (Readable | Transform)[] = [new PersistenceWriter(this.storage)];
    if (header.gzip) {
      stages.push(createGzip({ level: compressionLevel }));
    }
    let hmac: crypto.Hmac | undefined;
    if (this.secret) {
      const keys = await this.deriveKeys(this.salt ?? crypto.randomBytes(16));
      const iv = crypto.randomBytes(16);
      header.cipher = cipher;
      header.iv = iv.toString("hex");
      header.salt = keys.salt.toString("hex");
      stages.push(crypto.createCipheriv(cipher, new Uint8Array(keys.encryption), new Uint8Array(iv)));
      hmac = crypto.createHmac("sha256", new Uint8Array(keys.authentication));
    }
    const headerLine = `${PERSISTENCE_MAGIC}${JSON.stringify(header)}\n`;
    if (hmac) {
      stages.push(new AuthenticationTrailer(hmac.update(headerLine)));
    }

    mkdirSync(dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      const dest = createWriteStream(tmpPath, { mode: 0o600 });
      dest.write(headerLine);
      await pipeline([...stages, dest] as any);
      await rename(tmpPath, targetPath);
      this.log("DEBUG", "Persisted memory data");
    } catch (err) {
      rmSync(tmpPath, { force: true });
      this.log("ERROR", "Cannot persist memory data", err);
      throw err;
    }
  }

  /**
   * Load a persisted memory data
   *
   * Nothing is kept of a file that cannot be read to its end, or whose authentication code does not match.
   * A file of a previous format is read too: the next save writes the current one.
   * @returns true when the file has the current format
   */
  async load(): Promise<boolean> {
    const data = new Map<string, string>();
    const fh = await open(this.parameters.persistence.path, "r");
    let current = true;
    try {
      const { size } = await fh.stat();
      const head = Buffer.alloc(Math.min(size, PERSISTENCE_HEADER_MAX));
      await fh.read(new Uint8Array(head.buffer, head.byteOffset, head.byteLength), 0, head.byteLength, 0);
      const header = this.readHeader(head);
      if (header) {
        await this.loadCurrent(fh, size, header.length, header.value, data);
      } else {
        current = false;
        await this.loadLegacy(fh, size, data);
      }
    } finally {
      await fh.close();
    }
    for (const [key, value] of data) {
      this.storage.set(key, value);
    }
    this.log("DEBUG", "Load memory data");
    return current;
  }

  /**
   * Read the header of a persistence file
   * @param head - the first bytes of the file
   * @returns the header and its length in bytes, undefined for a file of a previous format
   * @throws Error when the file has the mark of the current format and no header
   */
  private readHeader(head: Buffer): { value: PersistenceHeader; length: number } | undefined {
    if (!head.toString("latin1").startsWith(PERSISTENCE_MAGIC)) {
      return undefined;
    }
    const end = head.indexOf("\n");
    let value: any;
    try {
      value = JSON.parse(head.subarray(PERSISTENCE_MAGIC.length, end).toString("utf8"));
    } catch {
      // Reported below
    }
    // Never read as a previous format: those are not authenticated
    if (end < 0 || value === null || typeof value !== "object" || typeof value.gzip !== "boolean") {
      throw new Error("malformed header");
    }
    return { value, length: end + 1 };
  }

  /**
   * Load a file of the current format
   * @param fh - the file
   * @param size - its size
   * @param start - where its records start
   * @param header - its header
   * @param data - the map to fill
   */
  private async loadCurrent(
    fh: FileHandle,
    size: number,
    start: number,
    header: PersistenceHeader,
    data: Map<string, string>
  ): Promise<void> {
    const encrypted = header.cipher !== undefined;
    if (!!this.secret !== encrypted) {
      throw new Error(
        encrypted ? "the file is encrypted: no key is set" : "the file is not encrypted while a key is configured"
      );
    }
    const end = size - (encrypted ? PERSISTENCE_MAC_SIZE : 0);
    if (end <= start) {
      throw new Error("truncated");
    }
    const stages: Transform[] = [];
    if (encrypted) {
      if (!/^[0-9a-f]{32}$/.test(header.iv) || !/^[0-9a-f]{32}$/.test(header.salt)) {
        throw new Error("malformed header");
      }
      const keys = await this.deriveKeys(Buffer.from(header.salt, "hex"));
      // Authenticated before a byte of it is decrypted
      const hmac = crypto.createHmac("sha256", new Uint8Array(keys.authentication));
      for await (const chunk of fh.createReadStream({ start: 0, end: end - 1, autoClose: false })) {
        hmac.update(chunk);
      }
      const expected = Buffer.alloc(PERSISTENCE_MAC_SIZE);
      await fh.read(new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength), 0, expected.length, end);
      if (!crypto.timingSafeEqual(new Uint8Array(hmac.digest()), new Uint8Array(expected))) {
        throw new Error("the authentication code does not match: wrong key, or a file changed outside the store");
      }
      stages.push(
        crypto.createDecipheriv(
          header.cipher,
          new Uint8Array(keys.encryption),
          new Uint8Array(Buffer.from(header.iv, "hex"))
        )
      );
    }
    if (header.gzip) {
      stages.push(createGunzip());
    }
    await pipeline([
      fh.createReadStream({ start, end: end - 1, autoClose: false }),
      ...stages,
      new PersistenceReader(data)
    ] as any);
  }

  /**
   * Load a file of a previous format: an initialization vector then the encrypted content when a key is set,
   * compressed or not
   * @param fh - the file
   * @param size - its size
   * @param data - the map to fill
   */
  private async loadLegacy(fh: FileHandle, size: number, data: Map<string, string>): Promise<void> {
    let content = Buffer.alloc(size);
    await fh.read(new Uint8Array(content.buffer, content.byteOffset, content.byteLength), 0, size, 0);
    if (this.secret) {
      const decipher = crypto.createDecipheriv(
        this.parameters.persistence.cipher,
        new Uint8Array(crypto.createHash("sha256").update(this.secret).digest()),
        new Uint8Array(content.subarray(0, 16))
      );
      content = Buffer.concat([
        new Uint8Array(decipher.update(new Uint8Array(content.subarray(16)))),
        new Uint8Array(decipher.final())
      ]);
    }
    if (content[0] === 0x1f && content[1] === 0x8b) {
      content = gunzipSync(new Uint8Array(content));
    }
    // Content read with another key than the one it was written with is not text
    const skipped = readLegacyPersistence(new TextDecoder("utf-8", { fatal: true }).decode(content), data);
    if (skipped) {
      this.log("WARN", `${this.getName()} persistence: ${skipped} lines are not entries and were left out`);
    }
  }

  /**
   * @override
   */
  async init(): Promise<this> {
    if (this.parameters.persistence) {
      const { keyEnv, path } = this.parameters.persistence;
      const key = keyEnv ? process.env[keyEnv] : this.parameters.persistence.key;
      if (keyEnv && !key) {
        throw new WebdaError.CodeError(
          "PERSISTENCE_KEY_MISSING",
          `${this.getName()} persistence is encrypted with the key of the ${keyEnv} environment variable: set it`
        );
      }
      this.secret = key || undefined;
      if (existsSync(path)) {
        let current: boolean;
        try {
          current = await this.load();
        } catch (err) {
          // Starting empty would overwrite the file at the first write
          throw new WebdaError.CodeError(
            "PERSISTENCE_UNREADABLE",
            `${this.getName()} cannot read its persistence file ${path} (${err.message}): restore it, or ` +
              "remove it to start empty"
          );
        }
        if (!current) {
          await this.persist();
        }
      }
      this.setPersistence();
    }
    return super.init();
  }

  /**
   * Set the persistence function if needed
   */
  setPersistence() {
    // Set a proxy if we need to delay the persistence
    if (this.parameters.persistence.delay > 0) {
      // CustomMap
      this.storage.persistence = () => {
        const timeout = async () => {
          // If we are already persisting, wait for it to finish
          if (this.persistencePromise) {
            this.persistenceTimeout ??= setTimeout(timeout, this.parameters.persistence.delay);
            return;
          }
          this.persistencePromise = this.persist();
          await this.persistencePromise;
          this.persistencePromise = null;
        };
        this.persistenceTimeout ??= setTimeout(timeout, this.parameters.persistence.delay);
      };
      const originalSet = this.storage.set;
      this.storage.set = (key: string, object: string) => {
        const res = originalSet.call(this.storage, key, object);
        this.storage.persistence();
        return res;
      };
    }
  }

  /**
   * Ensure the store is saved if persistence is on
   */
  async stop(): Promise<void> {
    if (this.parameters.persistence) {
      await this.persist();
    }
  }

  /**
   * Get or create a MemoryRepository for the given model, using the shared storage map
   * @param model - the model to use
   * @returns the result
   */
  @InstanceCache()
  getRepository<T extends ModelClass>(model: T): Repository<T> {
    // Use our own storage to allow persistence
    const meta = useModelMetadata(model);
    const pks = meta.PrimaryKey;
    const inner = new MemoryRepository<T>(model, pks, meta.PrimaryKeySeparator, this.storage);
    // Wrap in EventRepository so typed CRUD events (Created/Updated/...) fire;
    // consumers reach them via useRepository(model).on(...).
    // Untyped rows of the shared storage belong to the first model of the store
    return new EventRepository<T>(model, pks, inner, meta.PrimaryKeySeparator).setTableRoot(
      this.getTableRoot()
    ) as unknown as Repository<T>;
  }

  /**
   * One table: the store storage, named after the store
   * @override
   */
  getRawTables(): RawTable[] {
    return [{ name: this.getName(), root: this.getTableRoot() }];
  }

  /**
   * @override
   */
  async rawPages(table: string, batchSize: number, token?: string): Promise<RawPage> {
    this.checkSingleTable(table);
    return mapRawPage(this.storage, table, batchSize, token);
  }

  /**
   * @override
   */
  async rawPatch(table: string, key: string, patch: RawPatch): Promise<void> {
    this.checkSingleTable(table);
    mapRawPatch(this.storage, key, patch);
  }

  /**
   * Rewrite the Webda 3 types of the store to their Webda 4 identifiers
   * @param dryRun - only count the rows to migrate, write nothing
   * @param batch - rows per page
   * @param allowUnknown - exit with 0 even when rows keep an unknown or ambiguous type
   * @returns the exit code
   */
  @Command("migrate", {
    description: "Rewrite the Webda 3 types of the stores to their Webda 4 identifiers",
    phase: "initialized"
  })
  async migrate(
    /** @description Only count the rows to migrate, write nothing */
    dryRun: boolean = false,
    /** @description Rows per page */
    batch: number = 500,
    /** @description Exit with 0 even when rows keep an unknown or ambiguous type */
    allowUnknown: boolean = false
  ): Promise<number> {
    return this.migrateCommand(dryRun, batch, allowUnknown);
  }
}
