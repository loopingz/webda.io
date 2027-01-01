import * as crypto from "node:crypto";
import { createWriteStream, mkdirSync, rmSync, statSync } from "node:fs";
import { open, readFile, rename, writeFile, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { Store, StoreParameters } from "./store.js";
import { EventRepository, MemoryRepository, TypeIndexedMap, type ModelClass, type Repository } from "@webda/models";
import { InstanceCache } from "../cache/cache.js";
import { useModelMetadata } from "../core/hooks.js";
import * as WebdaError from "../errors/errors.js";
import { Command } from "../services/command.js";
import { SecretString } from "../services/cryptoservice.service.js";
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
     *
     * The application does not start when this file exists and cannot be read, with another key for example.
     */
    path: string;
    /**
     * Encryption key for AES encryption
     */
    key?: string | SecretString;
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

/** First character of a line that earlier versions keep as an entry they do not understand */
const PERSISTENCE_ESCAPE = "\0";

/**
 * Encode one entry as a line of the persistence file: the key, a tab, the stored JSON text
 *
 * A key that would end the line or the field is written as a JSON string after a NUL character, and so is a value
 * holding a tab or a line feed, after a second one. An earlier version reads such a line as an entry of another key and
 * writes it back as it is.
 * @param key - the storage key
 * @param value - the stored value
 * @param first - this line starts the file, where a brace would announce a file made of one JSON object
 * @returns the line, with its line feed
 */
export function encodePersistedEntry(key: string, value: unknown, first: boolean = false): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
  if (/[\t\n]/.test(text)) {
    return `${PERSISTENCE_ESCAPE}${PERSISTENCE_ESCAPE}${JSON.stringify(key)}\t${JSON.stringify(text)}\n`;
  }
  const plain = key !== "" && !/[\t\n]/.test(key) && !key.startsWith(PERSISTENCE_ESCAPE);
  return `${plain && !(first && key.startsWith("{")) ? key : PERSISTENCE_ESCAPE + JSON.stringify(key)}\t${text}\n`;
}

/**
 * Decode a line written by {@link encodePersistedEntry}, or by an earlier version
 *
 * Earlier versions did not escape their keys: a line without a key or without a tab is the fragment of a key holding
 * a line feed, and the key of a line with several tabs goes to the last one, since JSON text holds none.
 * @param line - the line, without its line feed
 * @returns the key and the stored value, undefined when the line is not an entry
 */
export function decodePersistedEntry(line: string): [string, string] | undefined {
  const tab = line.indexOf("\t");
  if (tab <= 0) {
    return undefined;
  }
  const key = line.substring(0, tab);
  const value = line.substring(tab + 1);
  if (!key.startsWith(PERSISTENCE_ESCAPE)) {
    const last = line.lastIndexOf("\t");
    return last > tab && line.startsWith("{", last + 1)
      ? [line.substring(0, last), line.substring(last + 1)]
      : [key, value];
  }
  const escapedValue = key.startsWith(PERSISTENCE_ESCAPE, 1);
  try {
    const entry: unknown[] = [
      JSON.parse(key.substring(escapedValue ? 2 : 1)),
      escapedValue ? JSON.parse(value) : value
    ];
    if (entry.every(part => typeof part === "string")) {
      return entry as [string, string];
    }
  } catch {
    // The raw key of an earlier version
  }
  return [key, value];
}

/**
 * Authentication code of the entries of an encrypted file
 * @param secret - the configured key
 * @returns the code, to feed with the entries
 */
function persistenceHmac(secret: string): crypto.Hmac {
  return crypto.createHmac(
    "sha256",
    new Uint8Array(crypto.createHmac("sha256", secret).update("webda-memory-store").digest())
  );
}

/**
 * Readable stream of the entries of a storage map
 *
 * It ends with their count, and their authentication code when there is a key, on a line without line feed: earlier
 * versions leave out such a line.
 */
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
   * @param hmac - the authentication code, when the file is encrypted
   */
  constructor(
    protected storage: Map<string, string>,
    protected hmac?: crypto.Hmac
  ) {
    super();
    this.keys = [...storage.keys()];
  }

  /** Push the next entry, then the end line and the end of the stream */
  _read() {
    while (this.index < this.keys.length) {
      const key = this.keys[this.index++];
      const value = this.storage.get(key);
      // Deleted since the stream started
      if (value === undefined) {
        continue;
      }
      const line = encodePersistedEntry(key, value, this.count === 0);
      this.count++;
      this.hmac?.update(line);
      this.push(line);
      return;
    }
    this.push(`${PERSISTENCE_ESCAPE}=${this.count}${this.hmac ? ` ${this.hmac.digest("hex")}` : ""}`);
    this.push(null);
  }
}

/**
 * Writable stream reading a persistence file, decrypted and uncompressed, into a Map
 *
 * Also reads the files of earlier versions: the same lines without the end line, or one JSON object of the entries.
 */
class PersistenceReader extends Writable {
  /**
   * Lines that are not entries, left out
   */
  skipped: number = 0;
  /**
   * The file has the end line of the current version
   */
  complete: boolean = false;
  /**
   * Decoder of the bytes: a character may span two chunks, and content read with another key is not text
   */
  private decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  /**
   * Start of the line the next chunk continues
   */
  private current: string = "";
  /**
   * Lines read
   */
  private lines: number = 0;
  /**
   * The file is one JSON object, undefined before its first character
   */
  private json?: boolean;

  /** Create a new PersistenceReader
   * @param data - the map to fill
   * @param hmac - the authentication code, when the file is encrypted
   */
  constructor(
    protected data: Map<string, string>,
    protected hmac?: crypto.Hmac
  ) {
    super();
  }

  /**
   * Read the complete lines of a chunk
   * @param chunk - the data chunk
   * @param _encoding - unused
   * @param callback - the callback function
   */
  _write(chunk: any, _encoding: BufferEncoding, callback: (error?: Error) => void): void {
    try {
      this.read(this.decoder.decode(chunk, { stream: true }));
      callback();
    } catch (err: any) {
      callback(err);
    }
  }

  /**
   * Read the complete lines of a text
   * @param text - the text following the one already read
   */
  private read(text: string): void {
    this.current += text;
    this.json ??= this.current === "" ? undefined : this.current.startsWith("{");
    if (this.json) {
      return;
    }
    const lines = this.current.split("\n");
    this.current = lines.pop()!;
    for (const line of lines) {
      this.lines++;
      this.hmac?.update(`${line}\n`);
      const entry = decodePersistedEntry(line);
      if (entry) {
        this.data.set(...entry);
      } else if (line !== "") {
        this.skipped++;
      }
    }
  }

  /**
   * Check the file was read to its end
   * @param callback - the callback function
   */
  _final(callback: (error?: Error) => void): void {
    try {
      this.read(this.decoder.decode());
      if (this.json) {
        for (const [key, value] of Object.entries(this.parseObject())) {
          this.data.set(key, typeof value === "string" ? value : JSON.stringify(value));
        }
      } else if (this.current !== "") {
        this.checkEnd();
      }
      callback();
    } catch (err: any) {
      callback(err);
    }
  }

  /**
   * Parse a file made of one JSON object
   * @returns the object
   */
  private parseObject(): Record<string, unknown> {
    try {
      return JSON.parse(this.current);
    } catch {
      // The message of JSON.parse quotes the records
      throw new Error("not a JSON object");
    }
  }

  /**
   * Check the end line: a file that ends with anything else than it or a complete line was cut
   */
  private checkEnd(): void {
    const end = /^\0=(\d+)(?: ([0-9a-f]{64}))?$/.exec(this.current);
    if (!end || Number(end[1]) !== this.lines) {
      throw new Error("truncated");
    }
    if (
      this.hmac &&
      // Without a code, zeros: no digest of anything known
      !crypto.timingSafeEqual(
        new Uint8Array(this.hmac.digest()),
        new Uint8Array(Buffer.from(end[2] ?? "0".repeat(64), "hex"))
      )
    ) {
      throw new Error("the authentication code does not match");
    }
    this.complete = true;
  }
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
  private persistenceTimeout: ReturnType<typeof setTimeout> | null = null;
  /**
   * Current persistence
   */
  persistencePromise: Promise<void> | null = null;
  /**
   * Secret the persistence file is encrypted with, undefined for a plain file
   */
  private secret?: string;
  /**
   * Whether the store holds what its persistence file holds: until then, a save would replace the file by less
   */
  private loaded: boolean = false;
  /**
   * Persistence settings of the file that the store opened: a change of the configuration does not move its content
   */
  private opened?: MemoryStoreParameters["persistence"];

  /**
   * Persistence settings in use: the ones the store started with, the configured ones before it starts
   * @returns the settings
   */
  private get persistence(): MemoryStoreParameters["persistence"] {
    return this.opened ?? this.parameters.persistence;
  }

  /**
   * Encryption key of the persistence file, the same in every version
   * @param secret - the configured key
   * @returns the key
   */
  private encryptionKey(secret: string): Uint8Array {
    return new Uint8Array(crypto.createHash("sha256").update(secret).digest());
  }

  /**
   * Persist inmemory storage to file
   *
   * Called every `persistence.delay` ms
   *
   * The file holds one line per entry (see {@link encodePersistedEntry}) and an end line, compressed and encrypted as
   * configured. Earlier versions read it. It is only readable by its owner.
   *
   * We use stream to avoid consuming high memory
   * The objects are already in memory the JSON.parse/stringify would duplicate memory
   *
   * @throws CodeError PERSISTENCE_NOT_LOADED when the store did not start: it would replace the file by less
   */
  async persist() {
    if (this.persistenceTimeout) {
      clearTimeout(this.persistenceTimeout);
      this.persistenceTimeout = null;
    }
    if (!this.loaded) {
      throw new WebdaError.CodeError(
        "PERSISTENCE_NOT_LOADED",
        `${this.getName()} did not load its persistence file ${this.persistence!.path}: nothing is written`
      );
    }
    const { cipher, compressionLevel, path: targetPath } = this.persistence!;
    const stages: any[] = [new PersistenceWriter(this.storage, this.secret ? persistenceHmac(this.secret) : undefined)];
    if (compressionLevel! > 0) {
      stages.push(createGzip({ level: compressionLevel }));
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      const dest = createWriteStream(tmpPath, { mode: 0o600 });
      if (this.secret) {
        const iv = new Uint8Array(crypto.randomBytes(16));
        dest.write(iv);
        stages.push(crypto.createCipheriv(cipher!, this.encryptionKey(this.secret), iv));
      }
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
   * Nothing is kept of a file that cannot be read to its end, or whose authentication code does not match. The file
   * is not changed. When it holds lines that are not entries, a copy stays beside it: the next save would lose them.
   *
   * With a key, a file in clear without any entry is an empty store: earlier versions left one when they packaged the
   * application.
   */
  async load(): Promise<void> {
    const { path } = this.persistence!;
    const data = new Map<string, string>();
    let reader: PersistenceReader;
    try {
      reader = await this.readPersistence(data, this.secret);
    } catch (err) {
      const clear = new Map<string, string>();
      const fallbackReader = this.secret ? await this.readPersistence(clear).catch(() => undefined) : undefined;
      if (!fallbackReader || clear.size || fallbackReader.skipped) {
        throw err;
      }
      reader = fallbackReader;
      data.clear();
    }
    if (reader.skipped) {
      const copy = await this.keepCopy();
      this.log(
        "WARN",
        `${this.getName()} persistence: ${reader.skipped} lines of ${path} are not entries and were left out. ` +
          `The file is kept as ${copy}`
      );
    }
    if (this.secret && !reader.complete && data.size) {
      this.log(
        "WARN",
        `${this.getName()} persistence: ${path} has no authentication code, an earlier version wrote it`
      );
    }
    for (const [key, value] of data) {
      this.storage.set(key, value);
    }
    this.log("DEBUG", "Load memory data");
  }

  /**
   * Read the persistence file to its end
   * @param data - the map to fill
   * @param secret - the configured key, undefined for a file in clear
   * @returns the reader, with what it found
   */
  private async readPersistence(data: Map<string, string>, secret?: string): Promise<PersistenceReader> {
    const { path, cipher } = this.persistence!;
    const reader = new PersistenceReader(data, secret ? persistenceHmac(secret) : undefined);
    const fh = await open(path, "r");
    try {
      const { size } = await fh.stat();
      // Nothing was ever written: an empty store has an end line, or a vector when it is encrypted
      if (size > 0) {
        const stages: any[] = [];
        if (secret) {
          const iv = new Uint8Array(16);
          if ((await fh.read(iv, 0, 16, 0)).bytesRead < 16) {
            throw new Error("truncated");
          }
          stages.push(crypto.createDecipheriv(cipher!, this.encryptionKey(secret), iv));
        }
        const start = secret ? 16 : 0;
        if (await this.isCompressed(fh, secret)) {
          stages.push(createGunzip());
        }
        await pipeline([fh.createReadStream({ start, autoClose: false }), ...stages, reader] as any);
      }
    } finally {
      await fh.close();
    }
    return reader;
  }

  /**
   * Whether the content of the persistence file is compressed
   * @param fh - the file
   * @param secret - the configured key, undefined for a file in clear
   * @returns true for gzip content
   */
  private async isCompressed(fh: FileHandle, secret?: string): Promise<boolean> {
    const start = secret ? 16 : 0;
    // A block of the cipher at least: some decrypt nothing less
    const head = new Uint8Array(start + 32);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    let content = head.subarray(start, bytesRead);
    if (secret) {
      const decipher = crypto.createDecipheriv(
        this.persistence!.cipher!,
        this.encryptionKey(secret),
        head.subarray(0, 16)
      );
      content = new Uint8Array(decipher.update(content));
    }
    return content[0] === 0x1f && content[1] === 0x8b;
  }

  /**
   * Check if the persistence file exists
   * @returns false when there is no file, one that cannot be reached or is not a regular file is an error
   */
  private hasPersistenceFile(): boolean {
    try {
      // On Windows a folder can be opened, and has the size of an empty file
      if (!statSync(this.persistence!.path).isFile()) {
        throw Object.assign(new Error("not a regular file"), { syscall: "stat" });
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }

  /**
   * Copy the persistence file beside it, once for a given content
   * @returns the path of the copy
   */
  private async keepCopy(): Promise<string> {
    const { path } = this.persistence!;
    const content = new Uint8Array(await readFile(path));
    const copy = `${path}.${crypto.createHash("sha256").update(content).digest("hex").substring(0, 12)}.bak`;
    // Named after its content: writing it again changes nothing
    await writeFile(copy, content, { mode: 0o600 });
    return copy;
  }

  /**
   * @override
   */
  async init(): Promise<this> {
    if (this.parameters.persistence) {
      this.opened = { ...this.parameters.persistence };
      const { keyEnv, path } = this.opened;
      const key = keyEnv ? process.env[keyEnv] : <string>SecretString.unwrap(this.opened.key);
      if (keyEnv && !key) {
        throw new WebdaError.FatalInitError(
          `${this.getName()} persistence is encrypted with the key of the ${keyEnv} environment variable: set it`,
          { code: "PERSISTENCE_KEY_MISSING" }
        );
      }
      this.secret = key || undefined;
      try {
        if (this.hasPersistenceFile()) {
          await this.load();
        }
      } catch (err: any) {
        // Starting empty would overwrite the file at the first write
        if (err?.syscall) {
          throw new WebdaError.FatalInitError(
            `${this.getName()} cannot read its persistence file ${path} (${err.message}). Check the rights of the file ` +
              "and of its folder",
            { cause: err, code: "PERSISTENCE_UNREADABLE" }
          );
        }
        throw new WebdaError.FatalInitError(
          `${this.getName()} cannot read its persistence file ${path} (${err.message}). It was cut or changed, or ` +
            `it is ${this.secret ? "not encrypted with the configured key" : "encrypted and no key is set"}: ` +
            "restore it, or remove it to start empty",
          { cause: err, code: "PERSISTENCE_UNREADABLE" }
        );
      }
      this.loaded = true;
      this.setPersistence();
    }
    return super.init();
  }

  /**
   * Set the persistence function if needed
   */
  setPersistence() {
    // Set a proxy if we need to delay the persistence
    const getDelay = () => this.persistence!.delay!;
    if (getDelay() > 0) {
      // CustomMap
      this.storage.persistence = () => {
        const timeout = async () => {
          // If we are already persisting, wait for it to finish
          if (this.persistencePromise) {
            this.persistenceTimeout ??= setTimeout(timeout, getDelay());
            return;
          }
          this.persistencePromise = this.persist();
          await this.persistencePromise;
          this.persistencePromise = null;
        };
        this.persistenceTimeout ??= setTimeout(timeout, getDelay());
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
   * Ensure the store is saved if persistence is on, unless it did not start
   */
  async stop(): Promise<void> {
    if (this.loaded) {
      await this.persist();
    }
    await super.stop();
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
    return [{ name: this.getName(), root: this.getTableRoot(), models: this.getServedModels() }];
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
   * @param untypedModel - model of the untyped rows of a storage shared by several models
   * @param confirmUntyped - write this model on the rows it recognizes, only print them otherwise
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
    allowUnknown: boolean = false,
    /** @description Model of the rows without type, in a storage shared by several models: only print what it would do */
    untypedModel?: string,
    /** @description Write the model given by --untyped-model on the rows it recognizes */
    confirmUntyped: boolean = false
  ): Promise<number> {
    return this.migrateCommand(dryRun, batch, allowUnknown, untypedModel, confirmUntyped);
  }
}
