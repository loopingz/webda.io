import {
  EventRepository,
  InstanceCache,
  MemoryRepository,
  type ModelClass,
  type Repository,
  SecretString,
  Store,
  StoreParameters,
  useModelMetadata
} from "@webda/core";
import {
  closeValkey,
  connectValkey,
  requireValkey,
  type ValkeyClient,
  type ValkeyConnectionParameters
} from "./connection.js";
import { ValkeyTable } from "./table.js";

/**
 * Configuration for {@link ValkeyStore}
 */
export class ValkeyStoreParameters extends StoreParameters implements ValkeyConnectionParameters {
  /**
   * Address of the server: `valkey://[user:password@]host[:port][/database]`, `valkeys://` over TLS
   *
   * Can be encrypted with `webda config encrypt`
   * @example "valkey://localhost:6379"
   */
  url: string | SecretString;
  /**
   * The address is the one of a node of a Valkey Cluster
   *
   * @default false
   */
  cluster?: boolean;
  /**
   * Options given as they are to the client (`iovalkey`)
   */
  options?: { [key: string]: any };
  /**
   * Key of the hash that holds the objects: the name of the service when not set
   */
  table?: string;
  /**
   * How many times a write runs again when another writer changed the object meanwhile
   *
   * @default 10
   */
  maxRetries?: number;

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.maxRetries ??= 10;
    return this;
  }
}

/**
 * Store on a Valkey hash: one field for each object, holding its JSON
 *
 * The objects of every model of the store share the hash. A read or a write by key reads and writes one field, and a
 * write is atomic across the instances of the application. A query reads the whole hash and is evaluated in the
 * process: the store is meant for sessions, caches and small tables, not for the large ones.
 *
 * @WebdaModda ValkeyStore
 */
export default class ValkeyStore<K extends ValkeyStoreParameters = ValkeyStoreParameters> extends Store<K> {
  /**
   * Connection
   */
  client?: ValkeyClient;
  /**
   * The hash, as the repositories use it
   */
  protected table = new ValkeyTable(
    () => requireValkey(this.client),
    () => this.parameters.table ?? this.getName(),
    () => this.parameters.maxRetries as number,
    message => this.log("WARN", message)
  );

  /**
   * @override
   * @returns this service
   */
  async init(): Promise<this> {
    await super.init();
    this.parameters.with(params => this.connect(params));
    return this;
  }

  /**
   * Open the connection
   * @param params - the service parameters
   * @returns what closes the connection
   */
  protected connect(params: K): () => Promise<void> {
    this.client = connectValkey(params, err => this.log("ERROR", "Valkey connection", err.message));
    return () => this.disconnect();
  }

  /**
   * Close the connection
   */
  protected async disconnect(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    await closeValkey(client);
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    await this.disconnect();
    await super.stop();
  }

  /**
   * A repository of a model on the hash, without events
   * @param model - the model
   * @param pks - its primary key fields
   * @param separator - separator of a composite key
   * @returns the repository
   */
  createRepository<T extends ModelClass>(model: T, pks: string[], separator?: string): MemoryRepository<T> {
    return this.table.share(new MemoryRepository<T>(model, pks, separator, this.table.storage));
  }

  /**
   * @override
   */
  @InstanceCache()
  getRepository<T extends ModelClass>(model: T): Repository<T> {
    const meta = useModelMetadata(model);
    const inner = this.createRepository(model, meta.PrimaryKey, meta.PrimaryKeySeparator);
    return new EventRepository<T>(model, meta.PrimaryKey, inner, meta.PrimaryKeySeparator).setTableRoot(
      this.getTableRoot()
    ) as unknown as Repository<T>;
  }

  /**
   * Empty the store
   */
  async __clean(): Promise<void> {
    await this.table.clean();
  }
}

export { ValkeyStore };
