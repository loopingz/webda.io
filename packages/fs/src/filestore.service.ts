import * as fs from "fs";
import * as path from "path";
import {
  Store,
  StoreParameters,
  MemoryRepository,
  namespacedStorage,
  EventRepository,
  ModelClass,
  Repository,
  InstanceCache,
  useModelMetadata,
  Command,
  mapRawPage,
  mapRawPatch,
  type MigratableStore,
  type RawPage,
  type RawPatch,
  type RawTable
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
  /** Create a new FileBackedMap.
   * @param folder - the directory to store files in
   * @param extension - the file extension to use
   * @param beautify - the `space` argument of JSON.stringify for the files written, none to write them as given
   */
  constructor(
    private folder: string,
    private extension: string = ".json",
    private beautify?: string | number
  ) {
    super();
  }

  /**
   * Build the full filesystem path for a given key.
   *
   * @param key - the storage key
   * @returns the full file path
   */
  private filePath(key: string): string {
    return path.join(this.folder, `${key}${this.extension}`);
  }

  /**
   * Check whether a JSON file exists for the given key.
   *
   * @param key - the storage key
   * @returns true if the file exists
   */
  has(key: string): boolean {
    return fs.existsSync(this.filePath(key));
  }

  /**
   * Read and return the JSON content for a key, or undefined if missing.
   *
   * @param key - the storage key
   * @returns the JSON content or undefined
   */
  get(key: string): string | undefined {
    const p = this.filePath(key);
    if (!fs.existsSync(p)) return undefined;
    return fs.readFileSync(p, "utf-8");
  }

  /**
   * Write a JSON string value to the file for the given key.
   *
   * @param key - the storage key
   * @param value - the JSON string to write
   * @returns this map for chaining
   */
  set(key: string, value: string): this {
    // The repository hands the object serialized: it is only laid out again when asked to
    const content = this.beautify === undefined ? value : JSON.stringify(JSON.parse(value), undefined, this.beautify);
    fs.writeFileSync(this.filePath(key), content, "utf-8");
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
    if (!fs.existsSync(p)) return false;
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
   * Create the storage folder, and its missing parents, if it does not exist
   */
  computeParameters() {
    super.computeParameters();
    if (!fs.existsSync(this.parameters.folder)) {
      fs.mkdirSync(this.parameters.folder, { recursive: true });
    }
  }

  /**
   * @override
   */
  @InstanceCache()
  getRepository<T extends ModelClass>(model: T): Repository<T> {
    const meta = useModelMetadata(model);
    const inner = new MemoryRepository<T>(
      model,
      meta.PrimaryKey,
      meta.PrimaryKeySeparator,
      namespacedStorage(this.getStorage(), model, this.getTableRoot())
    );
    // Wrap in EventRepository so typed CRUD events fire; consumers reach them
    // via useRepository(model).on(...). simulateFind() only calls repo.get(),
    // which EventRepository proxies, so find() is unaffected.
    // Untyped files of the folder belong to the first model of the store
    return new EventRepository<T>(model, meta.PrimaryKey, inner, meta.PrimaryKeySeparator).setTableRoot(
      this.getTableRoot()
    ) as unknown as Repository<T>;
  }

  /**
   * The records of the framework models have their own file names
   * @override
   */
  protected hasNamespaces(): boolean {
    return true;
  }

  /**
   * The folder as a key/value map of JSON strings
   * @returns the map
   */
  protected getStorage(): Map<string, string> {
    return new FileBackedMap(this.parameters.folder, FileStore.EXTENSION, this.parameters.beautify);
  }

  /**
   * One table: the folder, named after the store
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
