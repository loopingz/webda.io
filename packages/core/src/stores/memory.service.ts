import * as crypto from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, rmSync, statSync } from "node:fs";
import { open, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { createGzip } from "node:zlib";
import { GunzipConditional } from "@webda/utils";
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

/**
 * Serialize an entry of the storage to one line: `<key>\t<JSON object>`
 *
 * A key or a value that this line cannot hold is written as a JSON string, after a first tab: `\t"<key>"\t<value>`.
 *
 * @param key - the key
 * @param value - the serialized object
 * @returns the line
 */
function writeLine(key: string, value: any): string {
  const object: string = typeof value === "string" ? value : JSON.stringify(value);
  const isLine = object.startsWith("{") && !object.includes("\n");
  const quoted = JSON.stringify(key);
  // A file that starts with `{` has the former format
  if (isLine && quoted === `"${key}"` && key !== "" && !key.startsWith("{")) {
    return `${key}\t${object}\n`;
  }
  return `\t${quoted}\t${isLine ? object : JSON.stringify(object)}\n`;
}

/**
 * Read a line of {@link writeLine}, or of a former version, which wrote every key as it is
 * @param line - the line, without its end
 * @returns the key and the value, undefined when it is not such a line
 */
function readLine(line: string): [string, string] | undefined {
  if (line.startsWith('\t"')) {
    const split = line.indexOf("\t", 1);
    try {
      const value = line.substring(split + 1);
      const object = value.startsWith("{") ? value : JSON.parse(value);
      return typeof object === "string" ? [JSON.parse(line.substring(1, split)), object] : undefined;
    } catch {
      return undefined;
    }
  }
  const split = line.indexOf("\t{");
  return split < 0 ? undefined : [line.substring(0, split), line.substring(split + 1)];
}

/** Readable stream that serializes a MemoryModelMap to line-delimited JSON */
class LDJSONMemoryStreamWriter extends Readable {
  /**
   * Data
   */
  private data: any[];
  /**
   * Index
   */
  private index: number = 0;

  /** Create a new LDJSONMemoryStreamWriter
   * @param storage - the memory model map to serialize
   */
  constructor(protected storage: MemoryModelMap) {
    super();
    this.data = [...storage.keys()];
  }

  /** Push the next key-value line or signal end of stream */
  _read() {
    if (this.index >= this.data.length) {
      this.push(null);
      return;
    }
    const key = this.data[this.index++];
    this.push(writeLine(key, this.storage.get(key)));
  }
}

/** Writable stream that parses line-delimited JSON or legacy JSON format into a Map */
class LDJSONMemoryStreamReader extends Writable {
  /**
   * Current
   */
  current: string = "";
  /**
   * Old format
   */
  oldFormat: string = undefined;
  /**
   * Whether first bytes is enabled
   */
  firstBytes: boolean = true;
  /**
   * Number of lines read
   */
  private lines: number = 0;
  /**
   * A character can be cut between two chunks
   */
  private decoder = new StringDecoder("utf8");
  /** Create a new LDJSONMemoryStreamReader
   * @param data - the map to populate from the stream
   */
  constructor(protected data: Map<string, string>) {
    super();
  }

  /**
   * Handle old format by storing it to memory to JSON.parse it later
   * Or read the new format to avoid parsing
   *
   * @param chunk - the data chunk
   * @param encoding - the encoding to use
   * @param callback - the callback function
   * @returns the result
   */
  _write(chunk: any, encoding: BufferEncoding, callback: (error?: Error) => void): void {
    if (this.firstBytes) {
      this.firstBytes = false;
      if (chunk[0] === "{".charCodeAt(0)) {
        this.oldFormat = "";
      }
    }
    if (this.oldFormat !== undefined) {
      this.oldFormat += this.decoder.write(chunk);
      callback();
      return;
    }

    // Split by new line
    const res = this.decoder.write(chunk).split("\n");
    // First chunk is the end of the last line
    res[0] = this.current + res[0];
    for (let i = 0; i < res.length - 1; i++) {
      this.lines++;
      const entry = readLine(res[i]);
      // It was not written by a store, or not with this key
      if (!entry) {
        callback(new Error(`line ${this.lines} cannot be read`));
        return;
      }
      this.data.set(...entry);
    }
    this.current = res[res.length - 1];

    callback();
  }

  /**
   * Finalize parsing, handling legacy JSON format conversion, and check that the file is complete
   * @param callback - the callback function
   */
  _final(callback: (error?: Error) => void): void {
    // Parse the content if old format
    if (this.oldFormat !== undefined) {
      let data: any;
      try {
        data = JSON.parse(this.oldFormat);
      } catch {
        // The message of JSON.parse quotes the text
        callback(new Error("unknown format"));
        return;
      }
      for (const i in data) {
        this.data.set(i, typeof data[i] === "string" ? data[i] : JSON.stringify(data[i]));
      }
    } else if (this.current !== "") {
      callback(new Error(`line ${this.lines + 1} is incomplete`));
      return;
    }
    callback();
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
  private persistenceTimeout;
  /**
   * Current persistence
   */
  persistencePromise = null;
  /**
   * AES encryption key
   */
  private key: Buffer;
  /**
   * The persistence file was read, or did not exist: it can be replaced
   */
  private persistenceLoaded: boolean = false;

  /**
   * Persist inmemory storage to file
   *
   * Called every this.parameters.persistence.delay ms
   *
   * We use stream to avoid consuming high memory
   * The objects are already in memory the JSON.parse/stringify would duplicate memory
   *
   * @throws CodeError PERSISTENCE_NOT_LOADED when the file exists and the store did not read it
   */
  async persist() {
    if (this.persistenceTimeout) {
      clearTimeout(this.persistenceTimeout);
      this.persistenceTimeout = null;
    }
    if (!this.persistenceLoaded && this.hasPersistenceFile()) {
      throw new WebdaError.CodeError(
        "PERSISTENCE_NOT_LOADED",
        `${this.parameters.persistence.path} was not loaded by ${this.getName()}: it is not replaced`
      );
    }
    let output: Readable = new LDJSONMemoryStreamWriter(this.storage);
    if (this.parameters.persistence.compressionLevel > 0) {
      output = output.pipe(
        createGzip({
          level: this.parameters.persistence.compressionLevel
        })
      );
    }

    const targetPath = this.parameters.persistence.path;
    mkdirSync(dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const dest = createWriteStream(tmpPath);
    if (this.key) {
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv(
        this.parameters.persistence.cipher,
        new Uint8Array(this.key),
        new Uint8Array(iv)
      );
      output = output.pipe(cipher);
      dest.write(iv);
    }
    output.pipe(dest);
    await new Promise<void>((resolve, reject) => {
      dest.on("finish", async () => {
        try {
          await rename(tmpPath, targetPath);
          this.log("DEBUG", "Persisted memory data");
          resolve();
        } catch (err) {
          rmSync(tmpPath, { force: true });
          this.log("ERROR", "Cannot persist memory data", err);
          reject(err);
        }
      });
      /* v8 ignore start */
      dest.on("error", err => {
        rmSync(tmpPath, { force: true });
        this.log("ERROR", "Cannot persist memory data", err);
        reject(err);
      });
      /* v8 ignore stop */
    });
  }

  /**
   * Check if the persistence file exists
   * @returns false when there is no file, a file that cannot be reached is an error
   */
  protected hasPersistenceFile(): boolean {
    try {
      statSync(this.parameters.persistence.path);
      return true;
    } catch (err) {
      if (err.code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }

  /**
   * Load a persisted memory data
   *
   * With a key, a file in clear without any record is accepted: former versions left one when they packaged the
   * application.
   */
  async load() {
    try {
      await this.readPersistence(this.storage, this.key);
    } catch (err) {
      const clear = new Map<string, string>();
      if (
        !this.key ||
        !(await this.readPersistence(clear).then(
          () => clear.size === 0,
          () => false
        ))
      ) {
        throw err;
      }
      this.storage.clear();
    }
    this.log("DEBUG", "Load memory data");
  }

  /**
   * Read the persistence file
   * @param data - the map to fill
   * @param key - the AES key, undefined for a file in clear
   */
  protected async readPersistence(data: Map<string, string>, key?: Buffer): Promise<void> {
    const { path, cipher } = this.parameters.persistence;
    const steps: NodeJS.ReadWriteStream[] = [];
    let start = 0;
    if (key) {
      const iv = new Uint8Array(16);
      const file = await open(path, "r");
      let bytesRead: number;
      try {
        ({ bytesRead } = await file.read(iv, 0, iv.length));
      } finally {
        await file.close();
      }
      // An empty file holds nothing
      if (bytesRead === 0) {
        return;
      }
      if (bytesRead < iv.length) {
        throw new Error("incomplete file");
      }
      start = iv.length;
      steps.push(crypto.createDecipheriv(cipher, new Uint8Array(key), iv));
    }
    // Uncompress if needed
    await pipeline(
      createReadStream(path, { start }),
      ...steps,
      new GunzipConditional(),
      new LDJSONMemoryStreamReader(data)
    );
  }

  /**
   * Compute the AES key of the persistence file
   * @returns the key, or undefined when the file is not encrypted
   */
  protected getPersistenceKey(): Buffer | undefined {
    const { keyEnv } = this.parameters.persistence;
    const key = keyEnv ? process.env[keyEnv] : SecretString.unwrap(this.parameters.persistence.key);
    if (keyEnv && !key) {
      throw new WebdaError.CodeError(
        "PERSISTENCE_KEY_MISSING",
        `${this.getName()} persistence is encrypted with the key of the ${keyEnv} environment variable: set it`
      );
    }
    return key
      ? crypto
          .createHash("sha256")
          .update(<string>key)
          .digest()
      : undefined;
  }

  /**
   * Load the persistence file
   *
   * @throws FatalInitError when the file exists and cannot be read: the application would replace it by an empty one
   * @override
   */
  async init(): Promise<this> {
    if (this.parameters.persistence) {
      const { path, keyEnv } = this.parameters.persistence;
      let exists = true;
      try {
        exists = this.hasPersistenceFile();
        this.key = this.getPersistenceKey();
        if (exists) {
          await this.load();
        }
      } catch (err) {
        if (!exists) {
          throw err;
        }
        const advice = err.syscall
          ? "Check the rights of the file and of its folder"
          : `Set ${
              keyEnv ? `the ${keyEnv} environment variable` : "persistence.key"
            } to the key that wrote it, or move the file to start with an empty store`;
        throw new WebdaError.FatalInitError(
          `${this.getName()} cannot read its persistence file ${path} (${err.message}). ${advice}`,
          { cause: err }
        );
      }
      this.persistenceLoaded = true;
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
   * Ensure the store is saved if persistence is on, unless it did not start
   */
  async stop(): Promise<void> {
    if (this.persistenceLoaded) {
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
