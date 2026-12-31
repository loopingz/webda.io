import { Container, CosmosClient, PatchOperation, SqlQuerySpec } from "@azure/cosmos";
import {
  EventRepository,
  InstanceCache,
  MemoryRepository,
  scanBudget,
  ModelClass,
  Repository,
  SecretString,
  ServiceParameters,
  Store,
  ModelNotFoundError,
  StoreNotFoundError,
  StoreParameters,
  UpdateConditionFailError,
  useModelMetadata,
  WebdaError
} from "@webda/core";
import * as QL from "@webda/ql";
import { AzureServiceParameters, getAzureCredential, loadAzureParameters } from "./azure-parameters.js";
import { AzureContributor, AzureDeployerInfo, AzureResourceContribution } from "./contributors.js";
import { armLiteral, armValue } from "../template.js";

/**
 * Items an empty Cosmos page counts for in the scan budget of a client query: the service does not tell how many it read
 */
const EMPTY_PAGE_ITEMS = 1000;

/** Cosmos DB NoSQL settings. All models in the store share a typed container. */
export class CosmosStoreParameters extends StoreParameters implements AzureServiceParameters {
  /**
   * Endpoint
   */
  endpoint!: string;
  /**
   * Key
   */
  key?: string | SecretString;
  /**
   * Database
   */
  database!: string;
  /**
   * Container
   */
  container!: string;
  /**
   * Partition key
   */
  partitionKey = "/id";
  /**
   * Create if not exists
   */
  createIfNotExists = false;
  /**
   * Throughput
   */
  throughput?: number;
  /**
   * Tenant ID
   */
  tenantId?: string;
  /**
   * Client ID
   */
  clientId?: string;
  /**
   * Client secret
   */
  clientSecret?: string | SecretString;
  /**
   * Subscription ID
   */
  subscriptionId?: string;

  /**
   * Perform load.
   * @override
   */
  load(params: any = {}): this {
    super.load(params);
    return loadAzureParameters(this);
  }
}

/**
 * Translate the supported WebdaQL filter subset with bound values and quoted field identifiers.
 * @param query - WebdaQL query or parsed filter
 * @returns SQL text and bound parameters
 */
export function cosmosQuery(query: QL.Query): SqlQuerySpec {
  const parameters: NonNullable<SqlQuerySpec["parameters"]> = [];
  const field = (path: string[]) =>
    (path[0] === "__type" ? "c" : 'c["value"]') + path.map(part => `[${JSON.stringify(part)}]`).join("");
  const bind = (value: any) => {
    const name = `@p${parameters.length}`;
    parameters.push({ name, value });
    return name;
  };
  const translate = (expression: QL.Expression): string => {
    if (expression instanceof QL.BooleanExpression) return expression.value ? "true" : "false";
    if (expression instanceof QL.AndExpression || expression instanceof QL.OrExpression) {
      return expression.children.length
        ? `(${expression.children.map(translate).join(` ${expression.operator} `)})`
        : expression.operator === "AND"
          ? "true"
          : "false";
    }
    if (!(expression instanceof QL.ComparisonExpression))
      throw new WebdaError.NotImplemented("Unsupported Cosmos query expression");
    const attribute = field(expression.attribute),
      value = expression.value;
    switch (expression.operator) {
      case "!=":
        return `(${attribute} != ${bind(value)} AND NOT IS_NULL(${attribute}))`;
      case "=":
      case ">":
      case ">=":
      case "<":
      case "<=":
        return `${attribute} ${expression.operator} ${bind(value)}`;
      case "IN":
        return `ARRAY_CONTAINS(${bind(value)}, ${attribute})`;
      case "CONTAINS":
        return `ARRAY_CONTAINS(${attribute}, ${bind(value)})`;
      case "LIKE":
        // Cosmos gives `[`, `]` and `^` a meaning in a pattern and has no default escape character
        return `${attribute} LIKE ${bind(
          QL.renderLikePattern(String(value), {
            any: "%",
            one: "_",
            literal: char => ("%_[]^!".includes(char) ? `!${char}` : char)
          })
        )} ESCAPE '!'`;
      case "IS NULL":
        return `(NOT IS_DEFINED(${attribute}) OR IS_NULL(${attribute}))`;
      case "IS NOT NULL":
        return `(IS_DEFINED(${attribute}) AND NOT IS_NULL(${attribute}))`;
      default:
        throw new WebdaError.NotImplemented(`Unsupported Cosmos query operator ${expression.operator}`);
    }
  };
  const filter = translate(query.filter);
  const order = query.orderBy?.map(item => `${field(item.field.split("."))} ${item.direction}`).join(", ");
  return { query: `SELECT * FROM c WHERE ${filter}${order ? ` ORDER BY ${order}` : ""}`, parameters };
}

/**
 * Cosmos document type definition
 */
type CosmosDocument = Record<string, any> & { id: string; value: Record<string, any>; _etag?: string };

/** Typed Cosmos repository. A serializer envelope preserves dates, behaviors and concrete model types. */
export class CosmosRepository<T extends ModelClass> extends MemoryRepository<T> {
  /**
   * Initialize the Azure integration.
   * @param model - Model class or model identifier
   * @param pks - Primary key field names
   * @param container - Lazy Cosmos container accessor
   * @param partitionKey - Cosmos partition key path, or what gives the current one
   * @param separator - Composite primary key separator
   */
  constructor(
    model: T,
    pks: string[],
    protected container: () => Container,
    partitionKey: string | (() => string) = "/id",
    separator?: string
  ) {
    super(model, pks, separator);
    this.partitionKeySource = typeof partitionKey === "function" ? partitionKey : () => partitionKey;
    void this.partitionKey;
  }

  /** What gives the partition key path: the container of the store can change while the application runs */
  protected partitionKeySource: () => string;
  /** The last partition key path that was checked */
  private checkedPartitionKey?: string;

  /**
   * Cosmos partition key path of the container that is used now
   * @returns the path, checked against the primary key
   */
  protected get partitionKey(): string {
    const partitionKey = this.partitionKeySource();
    if (partitionKey === this.checkedPartitionKey) return partitionKey;
    if (
      partitionKey !== "/id" &&
      (!/^\/[a-zA-Z]\w*$/.test(partitionKey) ||
        !this.pks.includes(partitionKey.slice(1)) ||
        ["value", "__type", "constructor", "prototype"].includes(partitionKey.slice(1)))
    ) {
      throw new WebdaError.BadRequest("A custom Cosmos partition key must name a top-level primary key field");
    }
    this.checkedPartitionKey = partitionKey;
    return partitionKey;
  }

  /**
   * Encode the model primary key as a Cosmos item identifier.
   * @param primaryKey - Model primary key
   * @returns The key result
   */
  protected key(primaryKey: any): string {
    return Buffer.from(this.getPrimaryKey(primaryKey).toString()).toString("base64url");
  }
  /**
   * Resolve the partition value from the primary key.
   * @param primaryKey - Model primary key
   * @returns The partition result
   */
  protected partition(primaryKey: any): string | number | boolean {
    if (this.partitionKey === "/id") return this.key(primaryKey);
    const value = (this.getPrimaryKey(primaryKey, true) as any)[this.partitionKey.slice(1)];
    if (!["string", "number", "boolean"].includes(typeof value))
      throw new WebdaError.BadRequest("Cosmos partition key requires a scalar value");
    return value;
  }
  /**
   * Address a Cosmos document by its item and partition keys.
   * @param primaryKey - Model primary key
   * @returns The item result
   */
  protected item(primaryKey: any) {
    return this.container().item(this.key(primaryKey), this.partition(primaryKey));
  }
  /**
   * Serialize a model into a typed Cosmos document.
   * @param item - Collection item or model instance
   * @param primaryKey - Key naming the document
   * @param stored - Document it replaces, which keeps a type that tells no model
   * @returns The document result
   */
  protected document(item: InstanceType<T>, primaryKey: any = item, stored?: CosmosDocument): CosmosDocument {
    const { __type, ...envelope } = JSON.parse(this.serialize(item));
    const type = stored ? this.writtenType(stored.__type, __type) : __type;
    return {
      ...envelope,
      ...(type === undefined ? {} : { __type: type }),
      id: this.key(primaryKey),
      ...(this.partitionKey === "/id" ? {} : { [this.partitionKey.slice(1)]: this.partition(item) })
    };
  }
  /**
   * Restore a typed model from a Cosmos document.
   * @param document - Stored Cosmos document
   * @returns The from document result
   */
  protected fromDocument(document: CosmosDocument): InstanceType<T> {
    const {
      id: _id,
      _etag: _etag,
      _rid: _rid,
      _self: _self,
      _attachments: _attachments,
      _ts: _ts,
      ...envelope
    } = document;
    if (this.partitionKey !== "/id") delete envelope[this.partitionKey.slice(1)];
    return this.deserialize(JSON.stringify(envelope));
  }
  /**
   * Map Cosmos storage errors to Webda errors.
   * @param primaryKey - Model primary key
   * @param error - Azure SDK error
   */
  protected translateError(primaryKey: any, error: unknown): never {
    const code = (error as { code?: number }).code;
    if (code === 404) throw new StoreNotFoundError(primaryKey, this.container().id);
    if (code === 412) throw new UpdateConditionFailError(primaryKey, "_etag", "current version");
    if (code === 409) throw new WebdaError.Conflict("Cosmos item already exists");
    throw error;
  }
  /**
   * Read a Cosmos document or raise the store not-found error, also for a document of another model, or of another key
   * stored under the same former string form.
   * @param primaryKey - Model primary key
   * @returns The read result
   */
  protected async read(primaryKey: any): Promise<CosmosDocument> {
    try {
      const { resource } = await this.item(primaryKey).read<CosmosDocument>();
      if (
        !resource ||
        !this.reachesRow(resource.__type) ||
        !this.holdsLocated(primaryKey, () => this.fromDocument(resource))
      )
        throw new StoreNotFoundError(primaryKey, this.container().id);
      return resource;
    } catch (error) {
      this.translateError(primaryKey, error);
    }
  }

  /**
   * Perform get.
   * @override
   */
  async get(primaryKey: any): Promise<any> {
    return this.readAt(primaryKey, async located => {
      try {
        return this.fromDocument(await this.read(located));
      } catch (error) {
        // Same error as every repository on a missing key
        if (error instanceof StoreNotFoundError) throw new ModelNotFoundError(String(this.getPrimaryKey(located)));
        throw error;
      }
    });
  }
  /**
   * Read several documents with one bulk request per group of keys.
   * @override
   */
  async getMany(primaryKeys: any[]): Promise<any[]> {
    return this.getByGroups(
      primaryKeys,
      async (keys, group) => {
        const results = await this.container().items.executeBulkOperations(
          group.map(primaryKey => ({
            operationType: "Read" as const,
            id: this.key(primaryKey),
            partitionKey: this.partition(primaryKey)
          }))
        );
        const found = new Map<string, CosmosDocument>();
        results.forEach(({ response, error }, i) => {
          // A read that did not succeed has an error and no response
          if (error) {
            if (error.code === 404) return;
            throw error;
          }
          const resource = response?.resourceBody as CosmosDocument | undefined;
          if (resource && this.reachesRow(resource.__type)) {
            found.set(keys[i], resource);
          }
        });
        return found;
      },
      resource => this.fromDocument(resource)
    );
  }

  /**
   * Read the type stored under a key, whatever the model of the document.
   * @override
   */
  async storedTypeAt(primaryKey: any): Promise<string | null | undefined> {
    try {
      const { resource } = await this.item(primaryKey).read<CosmosDocument>();
      return resource && (resource.__type ?? null);
    } catch (error) {
      if ((error as { code?: number }).code === 404) return undefined;
      throw error;
    }
  }

  /**
   * Remove the document of a key if it still has the type.
   * @override
   */
  async discardRow(primaryKey: any, type: string | null): Promise<void> {
    const item = this.item(primaryKey);
    try {
      const { resource } = await item.read<CosmosDocument>();
      if (resource && (resource.__type ?? null) === type) {
        await item.delete({ accessCondition: { type: "IfMatch", condition: resource._etag! } });
      }
    } catch (error) {
      // Another document took its place meanwhile
      if (![404, 412].includes((error as { code?: number }).code!)) throw error;
    }
  }

  /**
   * Perform exists.
   * @override
   */
  async exists(primaryKey: any): Promise<boolean> {
    return this.existsAt(primaryKey, async located => {
      try {
        await this.read(located);
        return true;
      } catch (error) {
        if (error instanceof StoreNotFoundError) return false;
        throw error;
      }
    });
  }
  /**
   * Perform create.
   * @override
   */
  async create(data: any, save = true): Promise<InstanceType<T>> {
    const item = this.buildItem(data);
    if (save) {
      try {
        await this.createAt(item, located => this.container().items.create(this.document(item, located)));
      } catch (error) {
        this.translateError(this.getPrimaryKey(item), error);
      }
    }
    return item;
  }

  /**
   * Validate a write condition against the current document.
   * @param primaryKey - Model primary key
   * @param document - Stored Cosmos document
   * @param field - Conditional write field
   * @param expected - Expected field value
   */
  protected checkWriteCondition(
    primaryKey: any,
    document: CosmosDocument,
    field?: string | null,
    expected?: any
  ): void {
    if (!field) return;
    if (!this.matchesCondition(field === "_etag" ? document : this.fromDocument(document), field, expected)) {
      throw new UpdateConditionFailError(primaryKey, field, expected);
    }
  }

  /**
   * Use the shared model mutation helpers, then submit the complete change atomically under the read ETag.
   * @param primaryKey - Model primary key
   * @param change - Model mutation applied through shared repository helpers
   * @param conditionField - Conditional write field
   * @param condition - Expected write condition
   * @param native - Native atomic Cosmos patch operations
   */
  protected async mutate(
    primaryKey: any,
    change: (repository: MemoryRepository<T>) => Promise<unknown>,
    conditionField?: string | null,
    condition?: any,
    native?: PatchOperation[]
  ): Promise<void> {
    const original = await this.read(primaryKey);
    this.checkWriteCondition(primaryKey, original, conditionField, condition);
    const storage = new Map<string, string>();
    const memory = new MemoryRepository(this.model, this.pks, this.separator, storage);
    // The key of the object, which is not the one of its document for a second key
    storage.set(memory.getPrimaryKey(primaryKey).toString(), this.serialize(this.fromDocument(original)));
    await change(memory);
    const changed = (await memory.get(primaryKey)) as InstanceType<T>;
    const updated = this.document(changed, primaryKey);
    if (updated.id !== original.id || this.getUID(changed) !== this.getUID(this.fromDocument(original)))
      throw new WebdaError.BadRequest("Cannot change a Cosmos primary key");
    const operations: PatchOperation[] = native ?? [];
    const path = (name: string) => `/value/${name.replace(/~/g, "~0").replace(/\//g, "~1")}`;
    // The shared helper set the `@updatedAt` of the model: the native operations do not carry it
    const updatedAt = native ? this.updatedAtAttribute() : undefined;
    if (updatedAt) {
      operations.push({ op: "set", path: path(updatedAt), value: updated.value[updatedAt] });
    }
    if (!native) {
      for (const [name, value] of Object.entries(updated.value)) {
        if (JSON.stringify(value) !== JSON.stringify(original.value[name]))
          operations.push({ op: "set", path: path(name), value });
      }
      for (const name of Object.keys(original.value))
        if (!(name in updated.value)) operations.push({ op: "remove", path: path(name) });
    }
    if (JSON.stringify(updated.$serializer) !== JSON.stringify(original.$serializer))
      operations.push({ op: "set", path: "/$serializer", value: updated.$serializer });
    if (!operations.length) return;
    if (operations.length > 10)
      throw new WebdaError.BadRequest(
        "Cosmos supports at most ten atomic patch operations; use update() for larger changes"
      );
    try {
      await this.item(primaryKey).patch(operations, {
        accessCondition: { type: "IfMatch", condition: original._etag! }
      });
    } catch (error) {
      this.translateError(primaryKey, error);
    }
  }

  /**
   * Perform update.
   * @override
   */
  async update(data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(data, async located => {
      const original = await this.read(located);
      this.checkWriteCondition(data, original, conditionField, condition);
      const existing = this.fromDocument(original);
      const clazz = (data instanceof this.model ? data.constructor : existing.constructor) as T;
      const memory = new MemoryRepository(clazz, this.pks, this.separator);
      const replacement = this.document((await memory.create(data, false)) as InstanceType<T>, located, original);
      if (replacement.id !== original.id) throw new WebdaError.BadRequest("Cannot change a Cosmos primary key");
      try {
        await this.item(located).replace(replacement, {
          accessCondition: { type: "IfMatch", condition: original._etag! }
        });
      } catch (error) {
        this.translateError(located, error);
      }
    });
  }
  /**
   * Perform patch.
   * @override
   */
  async patch(primaryKey: any, data: any, field?: any, expected?: any): Promise<void> {
    const key = this.getPrimaryKey(primaryKey, true) as Record<string, unknown>;
    if (this.pks.some(name => Object.prototype.hasOwnProperty.call(data, name) && data[name] !== key[name])) {
      throw new WebdaError.BadRequest("Cannot change a Cosmos primary key");
    }
    await this.writeAt(primaryKey, async located => {
      await this.mutate(located, repo => repo.patch(located, data), field, expected);
    });
  }
  /**
   * Replace one string of the document read, under its ETag: another write meanwhile is a mismatch.
   * @override
   */
  async compareAndSet(
    primaryKey: any,
    path: (string | number)[],
    expected: string,
    value: string
  ): Promise<boolean | undefined> {
    return this.setAt(primaryKey, async located => {
      let original: CosmosDocument;
      try {
        original = await this.read(located);
      } catch (error) {
        if (error instanceof StoreNotFoundError) return false;
        throw error;
      }
      const current = path.reduce<any>(
        (holder, segment) =>
          holder !== null && typeof holder === "object" && Object.prototype.hasOwnProperty.call(holder, segment)
            ? holder[segment]
            : undefined,
        original.value
      );
      if (current !== expected) return false;
      const pointer = path.map(segment => String(segment).replace(/~/g, "~0").replace(/\//g, "~1")).join("/");
      try {
        await this.item(located).patch([{ op: "set", path: `/value/${pointer}`, value }], {
          accessCondition: { type: "IfMatch", condition: original._etag! }
        });
        return true;
      } catch (error) {
        const code = (error as { code?: number }).code;
        if (code === 404 || code === 412) return false;
        throw error;
      }
    });
  }
  /**
   * Perform delete.
   * @override
   */
  async delete(primaryKey: any, field?: any, expected?: any): Promise<void> {
    try {
      await this.writeAt(primaryKey, async located => {
        const original = await this.read(located);
        this.checkWriteCondition(located, original, field, expected);
        try {
          await this.item(located).delete({ accessCondition: { type: "IfMatch", condition: original._etag! } });
        } catch (error) {
          this.translateError(located, error);
        }
      });
    } catch (error) {
      // Nothing is left to delete: as in every store, a delete without condition is then done
      if (!(error instanceof StoreNotFoundError) || (field !== undefined && field !== null)) {
        throw error;
      }
    }
  }
  /**
   * Perform remove attribute.
   * @override
   */
  async removeAttribute(primaryKey: any, attribute: any, field?: any, expected?: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      await this.mutate(located, repo => repo.removeAttribute(located, attribute), field, expected);
    });
  }
  /**
   * Perform increment attributes.
   * @override
   */
  async incrementAttributes(primaryKey: any, info: any, field?: any, expected?: any): Promise<Record<string, number>> {
    const entries: [string, number][] = Array.isArray(info)
      ? info.map(entry => (typeof entry === "string" ? [entry, 1] : [entry.property, entry.value ?? 1]))
      : Object.entries(info);
    const operations: PatchOperation[] = entries.map(([property, value]) => {
      if (
        !Number.isFinite(value) ||
        property.split(".").some(part => ["__proto__", "constructor", "prototype"].includes(part))
      )
        throw new WebdaError.BadRequest("Invalid Cosmos increment");
      return {
        op: "incr",
        path:
          "/value/" +
          property
            .split(".")
            .map(part => part.replace(/~/g, "~0").replace(/\//g, "~1"))
            .join("/"),
        value
      };
    });
    let updated: Record<string, number> = {};
    await this.writeAt(primaryKey, async located => {
      await this.mutate(
        located,
        async repo => {
          updated = (await repo.incrementAttributes(located, info)) as Record<string, number>;
        },
        field,
        expected,
        [...operations]
      );
    });
    return updated;
  }
  /**
   * Perform upsert item to collection.
   * @override
   */
  async upsertItemToCollection(
    primaryKey: any,
    collection: any,
    item: any,
    index?: number,
    field?: any,
    expected?: any
  ): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      await this.mutate(located, repo =>
        repo.upsertItemToCollection(located, collection, item, index, field, expected)
      );
    });
  }
  /**
   * Perform delete item from collection.
   * @override
   */
  async deleteItemFromCollection(
    primaryKey: any,
    collection: any,
    index: number,
    field?: any,
    expected?: any
  ): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      await this.mutate(located, repo => repo.deleteItemFromCollection(located, collection, index, field, expected));
    });
  }

  /**
   * Perform query.
   * @override
   */
  async query(
    query: string | any,
    params?: QL.QueryParameters
  ): Promise<{ results: InstanceType<T>[]; continuationToken?: string }> {
    const parsed =
      typeof query === "string" ? QL.parse(params ? QL.bind(query, params) : query) : QL.normalizeQuery(query);
    QL.assertFilterQuery(parsed);
    const types = this.acceptedTypes();
    if (types.length)
      parsed.filter = new QL.AndExpression([new QL.ComparisonExpression("IN", "__type", types), parsed.filter]);
    const result = await this.container()
      .items.query<CosmosDocument>(cosmosQuery(parsed), {
        maxItemCount: parsed.limit || 1000,
        continuationToken: parsed.continuationToken
      })
      .fetchNext();
    // Cosmos ends a page on its own request budget: an empty page with a token is one step of a longer scan
    if (!result.resources.length && result.continuationToken) {
      scanBudget()?.take(EMPTY_PAGE_ITEMS);
    }
    return {
      results: result.resources.map(document => this.fromDocument(document)),
      continuationToken: result.continuationToken
    };
  }
  /**
   * Perform iterate.
   * @override
   */
  async *iterate(query: string, params?: QL.QueryParameters): AsyncGenerator<InstanceType<T>> {
    const parsed = QL.parse(params ? QL.bind(query, params) : query);
    do {
      const page = await this.query(parsed);
      yield* page.results;
      parsed.continuationToken = page.continuationToken;
    } while (parsed.continuationToken);
  }
  /**
   * Delete in bulk: the generic fallback (matching keys collected up to LIMIT, then deleted one by one with
   * this repository's ETag-conditioned `delete`), no per-object event. A Cosmos transactional batch only
   * spans one partition, so it is not used here.
   * @override
   */
  async deleteMany(statement: string | QL.Query, params?: QL.QueryParameters): Promise<number> {
    return this.deleteManyByKey(statement, params);
  }
  /**
   * Update in bulk: the generic fallback (matching keys collected up to LIMIT, then patched one by one with
   * this repository's ETag-conditioned `patch`), no per-object event.
   * @override
   */
  async updateMany(statement: string | QL.Query, params?: QL.QueryParameters): Promise<number> {
    return this.updateManyByKey(statement, params);
  }
}

/** Cosmos DB NoSQL store using optimistic ETags and atomic document patches.
 * @WebdaModda
 */
export class CosmosStore extends Store<CosmosStoreParameters> implements AzureContributor {
  /**
   * Client
   */
  protected client!: CosmosClient;

  /**
   * Perform init.
   * @override
   */
  async init(): Promise<this> {
    await this.parameters.with(params => this.connect(params));
    await super.init();
    return this;
  }

  /**
   * Create the client, with the database and the container when `createIfNotExists` is set
   * @param p - Raw configuration parameters
   * @returns what disposes the client
   */
  protected async connect(p: CosmosStoreParameters): Promise<() => void> {
    const client = new CosmosClient({
      endpoint: p.endpoint,
      ...(p.key !== undefined ? { key: SecretString.from(p.key, "key") } : { aadCredentials: getAzureCredential(p) })
    });
    try {
      if (p.createIfNotExists) {
        await client.databases.createIfNotExists({ id: p.database });
        await client
          .database(p.database)
          .containers.createIfNotExists(
            { id: p.container, partitionKey: { paths: [p.partitionKey] } },
            { offerThroughput: p.throughput }
          );
      }
    } catch (error) {
      client.dispose();
      throw error;
    }
    this.client = client;
    return () => client.dispose();
  }

  /**
   * Perform get repository.
   * @override
   */
  @InstanceCache()
  getRepository<T extends ModelClass>(model: T): Repository<T> {
    const meta = useModelMetadata(model);
    // The repository checks the partition key that it is given, and reads it again for each item
    const repository = ServiceParameters.untracked(
      () =>
        new CosmosRepository(
          model,
          meta.PrimaryKey,
          () => this.client.database(this.parameters.database).container(this.parameters.container),
          () => this.parameters.partitionKey,
          meta.PrimaryKeySeparator
        )
    );
    return new EventRepository(
      model,
      meta.PrimaryKey,
      repository,
      meta.PrimaryKeySeparator
    ) as unknown as Repository<T>;
  }

  /**
   * Perform stop.
   * @override
   */
  async stop(): Promise<void> {
    this.client?.dispose();
    await super.stop();
  }

  /**
   * Describe the Azure resources and identity permissions required by this service.
   * @param deployer - Deployment scope and identity helpers
   * @returns The azure resources result
   */
  getAzureResources(deployer: AzureDeployerInfo): AzureResourceContribution {
    const p = this.parameters,
      account = new URL(p.endpoint).hostname.split(".")[0];
    const accountId = `/subscriptions/${deployer.resources.subscriptionId}/resourceGroups/${deployer.resources.resourceGroup}/providers/Microsoft.DocumentDB/databaseAccounts/${account}`;
    const databaseId = `${accountId}/sqlDatabases/${p.database}`;
    return {
      resources: [
        {
          type: "Microsoft.DocumentDB/databaseAccounts/sqlDatabases",
          apiVersion: "2024-11-15",
          name: `${account}/${p.database}`,
          properties: { resource: { id: p.database } }
        },
        {
          type: "Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers",
          apiVersion: "2024-11-15",
          name: `${account}/${p.database}/${p.container}`,
          dependsOn: [databaseId],
          properties: {
            resource: { id: p.container, partitionKey: { paths: [p.partitionKey], kind: "Hash" } },
            options: p.throughput ? { throughput: p.throughput } : {}
          }
        },
        {
          type: "Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments",
          apiVersion: "2024-11-15",
          name: `[concat(${armLiteral(`${account}/`)}, guid(${armLiteral(accountId)}, ${armLiteral(`${p.database}/${p.container}`)}, ${armValue(deployer.getAppPrincipalId())}))]`,
          dependsOn: [`${databaseId}/containers/${p.container}`],
          properties: {
            roleDefinitionId: `${accountId}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002`,
            scope: `${accountId}/dbs/${p.database}/colls/${p.container}`,
            principalId: deployer.getAppPrincipalId()
          }
        }
      ]
    };
  }
}
