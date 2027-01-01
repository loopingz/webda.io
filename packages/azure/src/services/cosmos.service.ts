import { Container, CosmosClient, PatchOperation, SqlQuerySpec } from "@azure/cosmos";
import {
  AlreadyExistsError,
  EventRepository,
  InstanceCache,
  InvalidPageTokenError,
  ScanLimitError,
  MemoryRepository,
  scanBudget,
  ModelClass,
  Repository,
  retryOnConflict,
  type ConflictRetryOptions,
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
   * Partition key path of the container: `/id`, or `/<field>` for a top-level field of the primary key of the model
   * @default "/id"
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
   * Time a write is read and sent again when the document keeps changing meanwhile, in milliseconds: past it the
   * write fails with `UpdateConditionFailError`
   * @default 30000
   */
  conflictTimeout?: number;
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
    if (
      this.conflictTimeout !== undefined &&
      !(typeof this.conflictTimeout === "number" && this.conflictTimeout >= 0)
    ) {
      throw new WebdaError.CodeError("COSMOS_CONFLICT_TIMEOUT", "conflictTimeout must be a time in milliseconds");
    }
    return loadAzureParameters(this);
  }
}

/**
 * Part of an ordered query: the documents that hold a value in the sorted field, in its order, or the ones that hold
 * none (`null` or no field)
 *
 * With the default indexing policy, Cosmos DB leaves out of an `ORDER BY` the documents without the sorted field:
 * they are read by a query of their own, with the ones holding `null`, before the others when ascending and after them
 * when descending.
 */
export type CosmosOrderPart = "defined" | "undefined";

/**
 * Documents holding one value of the sorted field, which Cosmos DB gives in no order of their keys: they are read by
 * key
 */
export interface CosmosTie {
  /**
   * The value of the sorted field
   */
  value: string | number | boolean;
  /**
   * Key after which the documents are read, all of them when undefined
   */
  after?: string | number;
  /**
   * Read the documents that follow the value in the order, in place of the ones holding it
   */
  past?: boolean;
}

/**
 * Where a page stands among the documents holding one value of the sorted field
 *
 * The documents with `value` were all read (`done`): the sorted query then reads the ones that follow the value, and
 * its token is the one of that query. Or they are read after the key `after`, from the token `inner` of Cosmos DB in
 * that read when it ended a page without a document.
 */
type CosmosTieToken = [value: string | number | boolean, done: boolean, after?: string | number | null, inner?: string];

/**
 * The document changed since it was read: its write is sent again from the new one
 */
class StaleDocumentError extends UpdateConditionFailError {}

/**
 * Token of a page of a query
 * @param part - index of the part of the query the next page reads
 * @param token - the continuation token of Cosmos DB in this part, none at its start
 * @param tie - where the page stands among the documents holding one value of the sorted field
 * @returns the token
 */
function cosmosToken(part: number, token?: string, tie?: CosmosTieToken): string {
  return Buffer.from(JSON.stringify([part, token ?? null, ...(tie ? [tie] : [])])).toString("base64url");
}

/**
 * Whether a value of a sorted field is one whose documents can be read by key: Cosmos DB compares it with `=`
 * @param value - the value
 * @returns true for a text, a number and a boolean
 */
function isTieValue(value: unknown): value is string | number | boolean {
  return ["string", "number", "boolean"].includes(typeof value);
}

/**
 * Read the token of a page of a query
 * @param token - a token of {@link cosmosToken}, undefined for the first page
 * @param parts - number of parts of the query
 * @returns the index of the part to read, the continuation token of Cosmos DB in it, and where the page stands among
 * the documents of one value
 * @throws InvalidPageTokenError for a token that is not one of this query
 */
function readCosmosToken(
  token: string | undefined,
  parts: number
): [number, string | undefined, CosmosTieToken | undefined] {
  if (token === undefined || token === "") {
    return [0, undefined, undefined];
  }
  let read: unknown;
  try {
    read = JSON.parse(Buffer.from(token, "base64url").toString());
  } catch {
    throw new InvalidPageTokenError();
  }
  const [part, inner, tie] = Array.isArray(read) ? read : [];
  if (!Number.isInteger(part) || part < 0 || part >= parts || (inner !== null && typeof inner !== "string")) {
    throw new InvalidPageTokenError();
  }
  if (
    tie !== undefined &&
    (!Array.isArray(tie) ||
      !isTieValue(tie[0]) ||
      typeof tie[1] !== "boolean" ||
      (tie[2] !== null && !["string", "number", "undefined"].includes(typeof tie[2])) ||
      !["string", "undefined"].includes(typeof tie[3]))
  ) {
    throw new InvalidPageTokenError();
  }
  return [part, inner ?? undefined, tie];
}

/**
 * Translate the supported WebdaQL filter subset with bound values and quoted field identifiers.
 * @param query - WebdaQL query or parsed filter
 * @param part - the part of a query ordered by one field to read, the whole query when undefined
 * @param key - the attribute holding the key of a document, which sorts the documents of a part that hold no value
 * @param tie - the documents of one value of the sorted field to read, by key, in place of the part, or the value
 * the part is read after
 * @returns SQL text and bound parameters
 */
export function cosmosQuery(query: QL.Query, part?: CosmosOrderPart, key?: string, tie?: CosmosTie): SqlQuerySpec {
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
      case "!=": {
        // Cosmos DB gives no result to a comparison of two types: a value of another type differs, null and a
        // missing attribute do not
        const sameType = { string: "IS_STRING", number: "IS_NUMBER", boolean: "IS_BOOL" }[typeof value as string];
        const differs = `${attribute} != ${bind(value)}`;
        return `(IS_DEFINED(${attribute}) AND NOT IS_NULL(${attribute}) AND ${
          sameType ? `(NOT ${sameType}(${attribute}) OR ${differs})` : differs
        })`;
      }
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
  if (part) {
    const sorted = field(query.orderBy![0].field.split("."));
    const byKey = key ? ` ORDER BY ${field([key])} ASC` : "";
    const none = `(NOT IS_DEFINED(${sorted}) OR IS_NULL(${sorted}))`;
    let text: string;
    if (tie?.past) {
      // The order of Cosmos DB over the types: booleans, numbers, texts, arrays then objects
      const types = ["IS_BOOL", "IS_NUMBER", "IS_STRING", "IS_ARRAY", "IS_OBJECT"];
      const type = { boolean: 0, number: 1, string: 2 }[typeof tie.value as "boolean" | "number" | "string"];
      const ascending = query.orderBy![0].direction === "ASC";
      const after = (ascending ? types.slice(type + 1) : types.slice(0, type)).map(name => `${name}(${sorted})`);
      if (typeof tie.value !== "boolean") after.unshift(`${sorted} ${ascending ? ">" : "<"} ${bind(tie.value)}`);
      else if (tie.value !== ascending) after.unshift(`${sorted} = ${bind(ascending)}`);
      text = `(${filter}) AND NOT ${none} AND (${after.join(" OR ") || "false"}) ORDER BY ${order}`;
    } else if (tie) {
      text = `(${filter}) AND ${sorted} = ${bind(tie.value)}`;
      if (tie.after !== undefined) text += ` AND ${field([key!])} > ${bind(tie.after)}`;
      text += byKey;
    } else {
      text = part === "undefined" ? `(${filter}) AND ${none}${byKey}` : `(${filter}) AND NOT ${none} ORDER BY ${order}`;
    }
    return { query: `SELECT * FROM c WHERE ${text}`, parameters };
  }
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
   * @param conflictTimeout - gives the time a write is sent again on conflicts, in milliseconds: 30 seconds when
   * undefined
   */
  constructor(
    model: T,
    pks: string[],
    protected container: () => Container,
    partitionKey: string | (() => string) = "/id",
    separator?: string,
    protected conflictTimeout: () => number | undefined = () => undefined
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
    if (code === 412) throw new StaleDocumentError(primaryKey, "_etag", "current version");
    if (code === 409) throw new AlreadyExistsError(String(primaryKey));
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
   * Read the document of a write
   * @param primaryKey - Model primary key
   * @param field - Conditional write field
   * @param expected - Expected field value
   * @returns the stored document
   * @throws StoreNotFoundError when there is none, UpdateConditionFailError when the write has a condition
   */
  protected async readWritten(primaryKey: any, field?: string | null, expected?: any): Promise<CosmosDocument> {
    try {
      return await this.read(primaryKey);
    } catch (error) {
      throw error instanceof StoreNotFoundError && field
        ? new UpdateConditionFailError(primaryKey, field, expected)
        : error;
    }
  }

  /**
   * The waits between two attempts of a write whose document keeps changing since it was read, and how long it is
   * sent again without `conflictTimeout`
   */
  protected conflictRetry: ConflictRetryOptions = {};

  /**
   * Run a write made of a read and of a replacement under the ETag that was read, again when another write changed
   * the document in between: only a condition that does not hold refuses a write
   * @param write - the read and the write
   * @returns the result of the write
   * @throws UpdateConditionFailError on `_etag` when the document still changes after `conflictTimeout`
   */
  protected async underETag<R>(write: () => Promise<R>): Promise<R> {
    const maxTime = this.conflictTimeout();
    return retryOnConflict(
      write,
      error => error instanceof StaleDocumentError,
      maxTime === undefined ? this.conflictRetry : { ...this.conflictRetry, maxTime }
    );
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
    await this.underETag(() => this.mutateOnce(primaryKey, change, conditionField, condition, native));
  }

  /**
   * Read a document, change it and write it under the ETag that was read: see {@link mutate}
   * @param primaryKey - Model primary key
   * @param change - Model mutation applied through shared repository helpers
   * @param conditionField - Conditional write field
   * @param condition - Expected write condition
   * @param native - Native atomic Cosmos patch operations
   */
  protected async mutateOnce(
    primaryKey: any,
    change: (repository: MemoryRepository<T>) => Promise<unknown>,
    conditionField?: string | null,
    condition?: any,
    native?: PatchOperation[]
  ): Promise<void> {
    const original = await this.readWritten(primaryKey, conditionField, condition);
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
    // Cosmos DB only increments a number: over a stored null, which counts from zero, the new value is set
    const at = (document: any, pointer: string) =>
      pointer
        .split("/")
        .slice(1)
        .map(part => part.replace(/~1/g, "/").replace(/~0/g, "~"))
        .reduce((holder, key) => holder?.[key], document);
    const operations: PatchOperation[] = (native ?? []).map(operation =>
      operation.op === "incr" && at(original, operation.path) === null
        ? { op: "set", path: operation.path, value: at(updated, operation.path) }
        : operation
    );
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
    await this.writeAt(data, located => this.underETag(() => this.replace(data, located, conditionField, condition)));
  }

  /**
   * Replace a document under the ETag that is read: see {@link update}
   * @param data - the object
   * @param located - the key of its document
   * @param conditionField - Conditional write field
   * @param condition - Expected write condition
   */
  protected async replace(data: any, located: any, conditionField?: any, condition?: any): Promise<void> {
    const original = await this.readWritten(located, conditionField, condition);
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
      await this.writeAt(primaryKey, located =>
        this.underETag(async () => {
          const original = await this.readWritten(located, field, expected);
          this.checkWriteCondition(located, original, field, expected);
          try {
            await this.item(located).delete({ accessCondition: { type: "IfMatch", condition: original._etag! } });
          } catch (error) {
            this.translateError(located, error);
          }
        })
      );
    } catch (error) {
      // Nothing is left to delete: as in every store, a delete without condition is then done
      if (!(error instanceof StoreNotFoundError)) {
        throw error;
      }
      // Deleted by another write since it was read: its condition does not hold anymore
      if (field) {
        throw new UpdateConditionFailError(error.key, field, expected);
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
      ).catch(error => this.withoutObject(error, field, expected));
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
      await this.mutate(located, repo =>
        repo.deleteItemFromCollection(located, collection, index, field, expected)
      ).catch(error => this.withoutObject(error, field, expected));
    });
  }

  /**
   * Give the error of a collection write its class: the condition of an item does not hold without its object
   * @param error - the error of the write
   * @param field - the field of the item to check
   * @param expected - its expected value
   */
  protected withoutObject(error: unknown, field: any, expected: any): never {
    throw error instanceof StoreNotFoundError && this.hasItemCondition(field, expected)
      ? new UpdateConditionFailError(error.key, String(field), expected)
      : error;
  }

  /**
   * Query the container
   *
   * A query sorted on one field is read in two parts (see {@link CosmosOrderPart}): no document is left out of its
   * results. Cosmos DB gives the documents with the same value in no order of their keys, and sorting them by key in
   * the database needs a composite index for each sorted field: the documents of the last value of a page, which may
   * go on in the next one, are read by key with a query of their own, and the ones of the other values are sorted
   * here. It takes a model with one key attribute: the documents of another one keep the order of Cosmos DB. A query
   * sorted on several fields needs a composite index the store does not create: its matches are read and sorted here.
   *
   * The token of a page names its part and holds the one of Cosmos DB, as text that needs no escaping in a query.
   * @override
   */
  async query(
    query: string | any,
    params?: QL.QueryParameters
  ): Promise<{ results: InstanceType<T>[]; continuationToken?: string }> {
    const parsed =
      typeof query === "string" ? QL.parse(params ? QL.bind(query, params) : query) : QL.normalizeQuery(query);
    QL.assertFilterQuery(parsed);
    const order = parsed.orderBy ?? [];
    if (order.length > 1) {
      return this.sortedPage(parsed as any, () => this.readAll(parsed));
    }
    const types = this.acceptedTypes();
    if (types.length)
      parsed.filter = new QL.AndExpression([new QL.ComparisonExpression("IN", "__type", types), parsed.filter]);
    if (parsed.limit === 0) {
      return { results: [] };
    }
    const parts: (CosmosOrderPart | undefined)[] =
      order.length === 0
        ? [undefined]
        : order[0].direction === "ASC"
          ? ["undefined", "defined"]
          : ["defined", "undefined"];
    const key = order.length && this.pks.length === 1 ? this.pks[0] : undefined;
    const limit = parsed.limit ?? 1000;
    const results: InstanceType<T>[] = [];
    let [part, token, tie] = readCosmosToken(parsed.continuationToken, parts.length);
    if (tie && (!key || parts[part] !== "defined")) throw new InvalidPageTokenError();
    const fetch = (sql: SqlQuerySpec, maxItemCount: number, continuationToken: string | undefined, sorted: boolean) =>
      this.container()
        .items.query<CosmosDocument>(sql, {
          maxItemCount,
          continuationToken,
          // Without it the SDK gives no token for a sorted query, which then looks finished after its first page
          ...(sorted ? { enableQueryControl: true } : {})
        })
        .fetchNext();
    const sortedValue = (document: CosmosDocument) =>
      order[0].field.split(".").reduce<any>((holder, name) => holder?.[name], document.value);
    const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);
    /**
     * Read by key documents holding one value of the sorted field, up to the size of the page
     *
     * Cosmos DB may end a page before its size, even without a document: its token is followed, as long as the query
     * of a client may read.
     * @param value - the value
     * @param after - the key the last page ended on
     * @param inner - the token of Cosmos DB in this read, when the last page ended on a page without document
     * @returns where the next page stands among them
     */
    const readTie = async (
      value: string | number | boolean,
      after?: string | number,
      inner?: string
    ): Promise<CosmosTieToken> => {
      const sql = cosmosQuery(parsed, "defined", key, { value, after });
      let last = after;
      for (;;) {
        const left = limit - results.length;
        // One more tells whether a next page has some to read
        const rest = await fetch(sql, left + 1, inner, true);
        const read = rest.resources.slice(0, left);
        results.push(...read.map(document => this.fromDocument(document)));
        if (read.length) last = read[read.length - 1].value[key!];
        inner = rest.continuationToken;
        if (rest.resources.length <= left && !inner) return [value, true];
        if (rest.resources.length >= left) return [value, false, last];
        if (!rest.resources.length) scanBudget()?.take(EMPTY_PAGE_ITEMS);
        if (scanBudget()?.exhausted) {
          // The token of Cosmos DB is the one of the read after `after`: it is kept when no document moved the key
          return last === after ? [value, false, after, inner] : [value, false, last];
        }
      }
    };
    const past = (): CosmosTie | undefined => (tie ? { value: tie[0], past: true } : undefined);
    if (tie && !tie[1]) {
      tie = await readTie(tie[0], tie[2] ?? undefined, tie[3]);
      if (!tie[1] || results.length >= limit) {
        return { results, continuationToken: cosmosToken(part, undefined, tie) };
      }
      // The sorted query goes on after the value: the token of the one that found it is not one of this query
      token = undefined;
    }
    for (;;) {
      const sorted = parts[part] === "defined";
      const result = await fetch(
        cosmosQuery(parsed, parts[part], key, sorted ? past() : undefined),
        limit - results.length,
        token,
        sorted || !!key
      );
      // Cosmos ends a page on its own request budget: an empty page with a token is one step of a longer scan
      if (!result.resources.length && result.continuationToken) {
        scanBudget()?.take(EMPTY_PAGE_ITEMS);
      }
      token = result.continuationToken;
      if (sorted && key) {
        const groups: CosmosDocument[][] = [];
        for (const document of result.resources) {
          const group = groups[groups.length - 1];
          if (group && same(sortedValue(group[0]), sortedValue(document))) group.push(document);
          else groups.push([document]);
        }
        // The last value may have documents in the next page of Cosmos DB
        const open = token ? groups.pop() : undefined;
        for (const group of groups) {
          group.sort((one, other) => (one.value[key] < other.value[key] ? -1 : 1));
          results.push(...group.map(document => this.fromDocument(document)));
        }
        if (open) {
          const value = sortedValue(open[0]);
          if (!isTieValue(value)) {
            results.push(...open.map(document => this.fromDocument(document)));
            return { results, continuationToken: cosmosToken(part, token, tie) };
          }
          // Its documents are read by key, then the ones that follow it with a query that leaves them out
          tie = await readTie(value);
          token = undefined;
          if (tie[1] && results.length < limit) continue;
          return { results, continuationToken: cosmosToken(part, undefined, tie) };
        }
      } else {
        results.push(...result.resources.map(document => this.fromDocument(document)));
      }
      if (token) {
        return { results, continuationToken: cosmosToken(part, token, tie) };
      }
      if (++part >= parts.length) {
        return { results };
      }
      tie = undefined;
      if (results.length >= limit) {
        return { results, continuationToken: cosmosToken(part) };
      }
    }
  }

  /**
   * Read every match of a query, in any order
   * @param query - the parsed query
   * @returns the matches
   * @throws ScanLimitError when the query of a client matches more than its scan budget reads
   */
  protected async readAll(query: QL.Query): Promise<InstanceType<T>[]> {
    const results: InstanceType<T>[] = [];
    const budget = scanBudget();
    let continuationToken: string | undefined;
    do {
      const page = await this.query({ ...query, orderBy: undefined, limit: 1000, continuationToken });
      results.push(...page.results);
      continuationToken = page.continuationToken;
      if (budget && (results.length > budget.limits.maxItems || (continuationToken && budget.exhausted))) {
        throw new ScanLimitError(`ORDER BY on more than ${budget.limits.maxItems} objects`);
      }
    } while (continuationToken);
    return results;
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
  protected client?: CosmosClient;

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
          () => {
            if (!this.client) {
              throw new WebdaError.ServiceUnavailable("CosmosStore is not initialized");
            }
            return this.client.database(this.parameters.database).container(this.parameters.container);
          },
          () => this.parameters.partitionKey,
          meta.PrimaryKeySeparator,
          () => this.parameters.conflictTimeout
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
    this.client = undefined;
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
