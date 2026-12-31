import { randomBytes } from "node:crypto";
import * as fs from "fs";
import * as path from "path";
import {
  Store,
  StoreParameters,
  MemoryRepository,
  EventRepository,
  ModelClass,
  Repository,
  InstanceCache,
  keyOrderPaging,
  useModelMetadata,
  Command,
  mapRawPage,
  mapRawPatch,
  WebdaError,
  type MigratableStore,
  type RawPage,
  type RawPatch,
  type RawTable,
  ServiceParameters
} from "@webda/core";

/** Configuration parameters for the JSON-file-backed store. */
export class FileStoreParameters extends StoreParameters {
  /**
   * Local path where to store all `json` files
   */
  folder: string;
  /**
   * Parameter sent to JSON.stringify when storing the json
   */
  beautify?: string | number;
}

/**
 * A Map-like storage backend backed by filesystem JSON files.
 * Keys are UUIDs; values are JSON strings of stored objects.
 */
class FileBackedMap extends Map<string, string> {
  /** The files are listed by name: a page of a query continues after the last file of the one before */
  readonly placeOf = keyOrderPaging.placeOf;
  /** See {@link placeOf} */
  readonly after = keyOrderPaging.after;

  /** Create a new FileBackedMap.
   * @param parameters - the directory to store files in, and the `space` argument of JSON.stringify for the files
   * written: read at each use, so that the map follows them
   * @param extension - the file extension to use
   */
  constructor(
    private parameters: Pick<FileStoreParameters, "folder" | "beautify">,
    private extension: string = ".json"
  ) {
    super();
  }

  /**
   * The directory of the files
   * @returns its path
   */
  private get folder(): string {
    // Read for each file: it is never the folder of the start
    return ServiceParameters.untracked(() => this.parameters.folder);
  }

  /**
   * The `space` argument of JSON.stringify for the files written
   * @returns the argument, undefined to write them as given
   */
  private get beautify(): string | number | undefined {
    return this.parameters.beautify;
  }

  /**
   * Build the full filesystem path for a given key.
   *
   * A key is an object identifier, possibly chosen by a client: it only names a file of the folder. One that is
   * not a single file name (a path separator, a NUL, longer than a file name can be) names no file
   *
   * @param key - the storage key
   * @returns the full file path, undefined when the key cannot name a file of the folder
   */
  private filePath(key: string): string | undefined {
    const name = `${key}${this.extension}`;
    if (name.includes("\0") || path.basename(name) !== name || Buffer.byteLength(name) > 255) {
      return undefined;
    }
    return path.join(this.folder, name);
  }

  /**
   * Check whether a JSON file exists for the given key.
   *
   * @param key - the storage key
   * @returns true if the file exists
   */
  has(key: string): boolean {
    const p = this.filePath(key);
    return p !== undefined && fs.existsSync(p);
  }

  /**
   * Read and return the JSON content for a key, or undefined if missing.
   *
   * @param key - the storage key
   * @returns the JSON content or undefined
   */
  get(key: string): string | undefined {
    const p = this.filePath(key);
    if (p === undefined) return undefined;
    let fd: number;
    try {
      fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ELOOP") return undefined;
      throw err;
    }
    try {
      if (!fs.fstatSync(fd).isFile()) return undefined;
      return fs.readFileSync(fd, "utf-8");
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Write a JSON string value atomically to the file for the given key.
   *
   * @param key - the storage key
   * @param value - the JSON string to write
   * @returns this map for chaining
   */
  set(key: string, value: string): this {
    // The repository hands the object serialized: it is only laid out again when asked to
    const content = this.beautify === undefined ? value : JSON.stringify(JSON.parse(value), undefined, this.beautify);
    const p = this.filePath(key);
    if (p === undefined) {
      throw new WebdaError.BadRequest("Invalid object identifier");
    }
    try {
      if (fs.lstatSync(p).isSymbolicLink()) {
        throw new WebdaError.BadRequest("Refusing to follow symbolic link");
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const tmp = `${p}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, content, { encoding: "utf-8", flag: "wx" });
      fs.renameSync(tmp, p);
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* temp cleanup best effort */
      }
      throw err;
    }
    return this;
  }

  /**
   * Remove the JSON file for the given key, returning true if it existed.
   *
   * @param key - the storage key
   * @returns true if the file was deleted
   */
  delete(key: string): boolean {
    const p = this.filePath(key);
    if (p === undefined || !fs.existsSync(p)) return false;
    fs.unlinkSync(p);
    return true;
  }

  /** Delete all JSON files in the backing folder. */
  clear(): void {
    if (fs.existsSync(this.folder)) {
      for (const f of fs.readdirSync(this.folder)) {
        if (f.endsWith(this.extension)) {
          fs.unlinkSync(path.join(this.folder, f));
        }
      }
    }
  }

  /**
   * Iterate over all stored keys by listing JSON files in the folder.
   *
   * @returns an iterator of storage keys
   */
  keys(): MapIterator<string> {
    if (!fs.existsSync(this.folder)) return [].values();
    const ext = this.extension;
    const files = fs
      .readdirSync(this.folder)
      .filter(f => f.endsWith(ext))
      .map(f => f.slice(0, f.length - ext.length))
      .sort();
    return files.values();
  }

  /**
   * Iterate over all key-value pairs stored in the folder.
   *
   * @returns an iterator of key-value pairs
   */
  [Symbol.iterator](): MapIterator<[string, string]> {
    const entries = [...this.keys()].map(key => [key, this.get(key)!] as [string, string]);
    return entries.values();
  }
}

/**
 * Simple file storage of object
 *
 * Storage structure
 *   /folder/{uuid}
 *
 * Parameters:
 *  folder: to store to
 *
 * @category CoreServices
 * @WebdaModda
 */
export class FileStore<K extends FileStoreParameters = FileStoreParameters>
  extends Store<K>
  implements MigratableStore
{
  /**
   * Extension
   */
  static EXTENSION = ".json";

  /**
   * @override
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => this.createFolder(params.folder));
    return this;
  }

  /**
   * Create the storage folder, and its missing parents, if it does not exist
   * @param folder - the storage folder
   */
  createFolder(folder: string): void {
    if (!fs.existsSync(folder)) {
      fs.mkdirSync(folder, { recursive: true });
    }
  }

  /**
   * @override
   */
  @InstanceCache()
  getRepository<T extends ModelClass>(model: T): Repository<T> {
    const meta = useModelMetadata(model);
    const inner = new MemoryRepository<T>(model, meta.PrimaryKey, meta.PrimaryKeySeparator, this.getStorage() as any);
    // Wrap in EventRepository so typed CRUD events fire; consumers reach them
    // via useRepository(model).on(...). simulateFind() only calls repo.get(),
    // which EventRepository proxies, so find() is unaffected.
    // Untyped files of the folder belong to the first model of the store
    return new EventRepository<T>(model, meta.PrimaryKey, inner, meta.PrimaryKeySeparator).setTableRoot(
      this.getTableRoot()
    ) as unknown as Repository<T>;
  }

  /**
   * The folder as a key/value map of JSON strings
   * @returns the map
   */
  protected getStorage(): Map<string, string> {
    return new FileBackedMap(this.parameters, FileStore.EXTENSION);
  }

  /**
   * One table: the folder, named after the store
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
    return mapRawPage(this.getStorage(), table, batchSize, token);
  }

  /**
   * @override
   */
  async rawPatch(table: string, key: string, patch: RawPatch): Promise<void> {
    this.checkSingleTable(table);
    mapRawPatch(this.getStorage(), key, patch);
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

  /**
   * @override
   */
  async __clean(): Promise<void> {
    fs.mkdirSync(this.parameters.folder, { recursive: true });
    for (const entry of fs.readdirSync(this.parameters.folder)) {
      fs.rmSync(`${this.parameters.folder}/${entry}`, { recursive: true, force: true });
    }
  }
}
