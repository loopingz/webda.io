import {
  AttributeValue,
  ConditionalCheckFailedException,
  DynamoDB,
  DynamoDBClient,
  QueryCommandOutput,
  ScanCommandOutput
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocument } from "@aws-sdk/lib-dynamodb";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AlreadyExistsError,
  Command,
  RawRowNotFound,
  EventRepository,
  InstanceCache,
  InvalidPageTokenError,
  MemoryRepository,
  scanBudget,
  ScanLimitError,
  SecretString,
  secondKeyPrefix,
  Store,
  ModelNotFoundError,
  NotANumberError,
  StoreNotFoundError,
  StoreParameters,
  UpdateConditionFailError,
  useModel,
  useModelMetadata,
  WebdaError,
  applyPath,
  readPatch,
  withStoredForm,
  writesOn
} from "@webda/core";
import type { MigratableStore, ModelClass, PathWrite, RawPage, RawPatch, RawTable, Repository } from "@webda/core";
import * as WebdaQL from "@webda/ql";
import { WorkerOutput } from "@webda/workout";
import { AWSServiceParameters, getAWSClientConfig, loadAWSParameters } from "./aws-parameters.js";
import type { CloudFormationContributor, CloudFormationDeployerInfo } from "./contributors.js";

/**
 * Name of the DynamoDB hash key attribute
 */
const KEY_ATTRIBUTE = "uuid";

/** Holds the `uuid` of an item whose second key does not contain it */
const OWN_KEY_ATTRIBUTE = "__key";
/**
 * Attribute storing the model identifier, used to rebuild subclasses
 */
const TYPE_ATTRIBUTE = "__type";

/**
 * DynamoDB global secondary indexes definition
 */
export interface DynamoGlobalIndexes {
  [key: string]: {
    /**
     * Hash key of the index
     */
    key: string;
    /**
     * Range key of the index
     *
     * An item without it is not in the index: the index is read only by a query that compares this attribute
     */
    sort?: string;
  };
}

/**
 * Define DynamoDB parameters
 */
export class DynamoStoreParameters extends StoreParameters implements AWSServiceParameters {
  /**
   * Custom endpoint (localstack, minio, ...)
   */
  endpoint?: string;
  /**
   * Static credentials, default to the AWS environment variables
   *
   * Can be encrypted with `webda config encrypt`
   */
  credentials?: {
    accessKeyId: string | SecretString;
    secretAccessKey: string | SecretString;
    sessionToken?: string | SecretString;
  };
  /**
   * AWS region
   * @default "us-east-1"
   */
  region?: string;

  /**
   * Table name
   */
  table: string;
  /**
   * Per-model table name overrides, keyed by model identifier
   *
   * Models not listed use `table`
   * @default {}
   */
  tables?: { [modelIdentifier: string]: string };
  /**
   * Additional global indexes
   * @default {}
   */
  globalIndexes?: DynamoGlobalIndexes;
  /**
   * CloudFormation customization
   */
  CloudFormation?: any;
  /**
   * Skip CloudFormation on deploy
   */
  CloudFormationSkip?: boolean;
  /**
   * Number of items read per page when the table is emptied (`__clean`, used by tests)
   */
  scanPage?: number;

  /**
   * @override
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    loadAWSParameters(this);
    if (this.table === undefined) {
      throw new WebdaError.CodeError("DYNAMODB_TABLE_PARAMETER_REQUIRED", "Need to define a table at least");
    }
    return this;
  }
}

/**
 * Result of a DynamoDB find before applying the residual filter
 */
export interface DynamoFindResult<T> {
  /**
   * Items returned by DynamoDB
   */
  results: T[];
  /**
   * For each item, the token of the page starting after it
   */
  tokens: string[];
  /**
   * Part of the query that DynamoDB cannot evaluate
   */
  filter: WebdaQL.Expression;
  /**
   * Next page token
   */
  continuationToken?: string;
}

/**
 * Items read by the first request of a filtered query; each next one reads ten times more, up to {@link MAX_PAGE}
 */
const FILTERED_PAGE = 100;

/**
 * Most items read by one request of a filtered query: DynamoDB also stops at 1 MB
 */
const MAX_PAGE = 1000;

/**
 * Continuation token of a DynamoDB key
 * @param key - the key of the last item read
 * @returns the token
 */
function pageToken(key: Record<string, any>): string {
  return Buffer.from(JSON.stringify(key)).toString("base64");
}

/**
 * DynamoDB key of a continuation token
 * @param token - a token written by {@link pageToken}
 * @returns the key to start after
 * @throws InvalidPageTokenError for any other token
 */
function startKey(token: string): Record<string, any> {
  let key: unknown;
  try {
    key = JSON.parse(Buffer.from(token, "base64").toString());
  } catch {
    throw new InvalidPageTokenError();
  }
  if (key === null || typeof key !== "object" || Array.isArray(key)) {
    throw new InvalidPageTokenError();
  }
  return key;
}

/**
 * Serialize a date for DynamoDB
 * @param date - the date to serialize
 * @returns ISO string
 */
function serializeDate(date: Date): string {
  return date.toISOString();
}

/**
 * Clean an object to store in DynamoDB
 *
 * Dates are converted to ISO strings, undefined values are removed. An empty string is a value and is kept. It is the
 * stored form of the object: its critical attributes are part of it.
 *
 * @param object - the value to clean
 * @returns the cleaned value
 */
export function cleanObject(object: any): any {
  return withStoredForm(() => cleanValue(object));
}

/**
 * Clean a value and what it holds, see {@link cleanObject}
 * @param object - the value to clean
 * @returns the cleaned value
 */
function cleanValue(object: any): any {
  if (object === null || typeof object !== "object") return object;
  if (object instanceof Date) {
    return serializeDate(object);
  }
  if (typeof object.toJSON === "function" && !Array.isArray(object)) {
    const json = object.toJSON();
    if (json !== object) {
      return cleanValue(json);
    }
  }
  const res: any = Array.isArray(object) ? [] : {};
  for (const i in object) {
    if (object[i] === undefined || typeof object[i] === "function") {
      // A list keeps its length: the items after a hole would move
      if (Array.isArray(object)) res[i] = null;
      continue;
    }
    res[i] = cleanValue(object[i]);
  }
  return res;
}

/** The times a patch is sent again after its item was read, when what is in the way of its paths keeps changing */
const PATCH_ATTEMPTS = 3;

/**
 * The writes of a patch, none of them inside another one: an update expression refuses two paths that overlap
 *
 * A path below an attribute or another path of the patch is written in the value of that one.
 * @param patch - the patch, its nested values keyed by dotted paths
 * @returns the writes, the attributes first
 */
export function itemWrites(patch: object): PathWrite[] {
  const { attributes, removed, paths } = readPatch(patch);
  const object = cleanObject(attributes);
  const writes: PathWrite[] = [
    ...Object.keys(object)
      .filter(name => object[name] !== undefined)
      .map(name => ({ path: [name], value: object[name] })),
    ...removed.map(name => ({ path: [name], value: undefined }))
  ];
  for (const { path, value } of [...paths].sort((a, b) => a.path.length - b.path.length)) {
    const cleaned = cleanObject({ value }).value;
    // A function is not stored, in an attribute either
    if (value !== undefined && cleaned === undefined) continue;
    const holder = writes.find(write => write.path.length < path.length && write.path.every((k, i) => k === path[i]));
    if (!holder) {
      writes.push({ path, value: cleaned });
    } else if (holder.value !== undefined || cleaned !== undefined) {
      const within = { value: holder.value };
      applyPath(within, ["value", ...path.slice(holder.path.length)].join("."), cleaned);
      holder.value = within.value;
    }
  }
  return writes;
}

/**
 * Most keys DynamoDB reads with one `BatchGetItem`
 */
const BATCH_GET_SIZE = 100;
/**
 * Requests made for the keys DynamoDB leaves unprocessed, before giving up
 */
const BATCH_GET_ATTEMPTS = 8;
/**
 * Delay in ms before asking again for unprocessed keys, doubled each time
 */
const BATCH_GET_DELAY = 25;

/**
 * The `__type` stored in an item
 * @param item - the DynamoDB item
 * @returns the type, undefined for an untyped item
 */
function storedType(item: any): string | undefined {
  const type = item?.[TYPE_ATTRIBUTE];
  return typeof type === "string" && type !== "" ? type : undefined;
}

/**
 * The `__type` of the item a refused write returns: the document client leaves it in the DynamoDB form
 * @param item - the item, undefined when the key does not exist
 * @returns the type, undefined when there is none
 */
function rawType(item: any): string | undefined {
  const type = item?.[TYPE_ATTRIBUTE];
  return typeof type === "string" ? type : type?.S;
}

/**
 * DynamoDB-backed repository for a single model class
 *
 * Every object is stored as one item, keyed by the string primary key in the
 * `uuid` hash key attribute.
 */
export class DynamoRepository<T extends ModelClass> extends MemoryRepository<T> {
  /**
   * Create a new DynamoRepository
   * @param model - the model class
   * @param pks - primary key field names
   * @param client - the DynamoDB document client, or what returns the current one
   * @param table - the table name
   * @param globalIndexes - global secondary indexes usable by queries
   * @param scanPage - scan page size used by __clean
   * @param storeName - store name used in errors
   * @param separator - primary key separator
   */
  constructor(
    model: T,
    pks: string[],
    client: DynamoDBDocument | (() => DynamoDBDocument),
    protected readonly table: string,
    protected readonly globalIndexes: DynamoGlobalIndexes = {},
    protected readonly scanPage?: number,
    protected readonly storeName: string = table,
    separator?: string
  ) {
    // Pass an empty Map — we do NOT use in-memory storage
    super(model, pks, separator, new Map<string, string>() as any);
    this.getClient = typeof client === "function" ? client : () => client;
  }

  /**
   * Get the DynamoDB document client of the store
   */
  protected readonly getClient: () => DynamoDBDocument;

  /**
   * The DynamoDB document client
   * @returns the client
   */
  protected get client(): DynamoDBDocument {
    return this.getClient();
  }

  /**
   * The backing table name
   * @returns the table name
   */
  getTable(): string {
    return this.table;
  }

  /**
   * Return the DynamoDB key of an object or primary key
   * @param primaryKey - the object or primary key
   * @returns the string key
   */
  protected getKey(primaryKey: any): string {
    return this.getPrimaryKey(primaryKey).toString();
  }

  /**
   * Whether an item key is the second key of a record of this model, holding the hash of its own key
   * @param key - the item key
   * @returns true for such a key
   */
  protected isHashedKey(key: any): boolean {
    const prefix = secondKeyPrefix(this.model);
    return prefix !== undefined && String(key).startsWith(`${prefix.slice(0, -1)}#`);
  }

  /**
   * The attributes that are a key of a global index: DynamoDB refuses an empty string or a null there, the attribute
   * is then not stored and the item is not in the index
   * @returns the names of the attributes
   */
  protected indexKeys(): string[] {
    return Object.values(this.globalIndexes).flatMap(({ key, sort }) => (sort ? [key, sort] : [key]));
  }

  /**
   * Convert a model or plain object to a DynamoDB item
   * @param data - the object to convert
   * @param type - the type to stamp, null for none: by default the one of the object, else of the model
   * @param key - its DynamoDB key, the string form of its primary key by default
   * @returns the item
   */
  toItem(
    data: any,
    type: string | null | undefined = this.declaredType(data) ?? (this.model as any).Metadata?.Identifier,
    key: string = this.getKey(data)
  ): any {
    const item = cleanObject(data);
    for (const name of this.indexKeys()) {
      if (item[name] === "" || item[name] === null) delete item[name];
    }
    const own = item[KEY_ATTRIBUTE];
    item[KEY_ATTRIBUTE] = key;
    // A type found in the data is never trusted
    delete item[TYPE_ATTRIBUTE];
    delete item[OWN_KEY_ATTRIBUTE];
    if (this.isHashedKey(item[KEY_ATTRIBUTE]) && this.pks.includes(KEY_ATTRIBUTE)) {
      item[OWN_KEY_ATTRIBUTE] = own;
    }
    if (typeof type === "string") {
      item[TYPE_ATTRIBUTE] = type;
    }
    return item;
  }

  /**
   * Convert a DynamoDB item to a model instance
   *
   * The `__type` attribute is used to instantiate the right subclass
   * @param item - the DynamoDB item
   * @returns the model instance
   */
  fromItem(item: any): InstanceType<T> {
    const data = { ...item };
    const type = data[TYPE_ATTRIBUTE];
    delete data[TYPE_ATTRIBUTE];
    const own = data[OWN_KEY_ATTRIBUTE];
    delete data[OWN_KEY_ATTRIBUTE];
    const typed = typeof type === "string" && type !== "";
    // An item loads as the class its type resolves to (a Webda 3 form included): a subclass item as the subclass
    const model: any = (typed && this.findModelClass(type)) || this.model;
    if (!this.pks.includes(KEY_ATTRIBUTE)) {
      delete data[KEY_ATTRIBUTE];
    } else {
      // The item of a framework model stored under its second key: the object holds its own
      const prefix = secondKeyPrefix(this.model);
      if (prefix && String(data[KEY_ATTRIBUTE]).startsWith(prefix)) {
        data[KEY_ATTRIBUTE] = data[KEY_ATTRIBUTE].slice(prefix.length);
      } else if (this.isHashedKey(data[KEY_ATTRIBUTE])) {
        data[KEY_ATTRIBUTE] = own;
      }
    }
    const instance = new model({}) as InstanceType<T>;
    if (typeof (instance as any).load === "function") {
      (instance as any).load(data);
    } else {
      Object.assign(instance as any, data);
    }
    if (type) {
      Object.defineProperty(instance, TYPE_ATTRIBUTE, {
        // The current identifier of a legacy type, the stored value when it is unknown or ambiguous
        value: typed ? this.currentTypeOf(instance, type) : type,
        enumerable: false,
        configurable: true,
        writable: true
      });
    }
    return instance;
  }

  /**
   * Add a write condition to the DynamoDB parameters
   * @param params - the DynamoDB parameters
   * @param writeCondition - the expected value, or the list of them for a list of fields
   * @param field - the field to check, or a list of them
   * @param prefix - prefix of the placeholders
   */
  setWriteCondition(params: any, writeCondition: any, field: string | string[], prefix: string = "cf"): void {
    if (Array.isArray(field)) {
      field.forEach((name, index) => this.setWriteCondition(params, writeCondition[index], name, `cf${index}x`));
      return;
    }
    params.ExpressionAttributeNames ??= {};
    params.ExpressionAttributeValues ??= {};
    let path = `#${prefix}`;
    if (field.includes(".")) {
      path = this.attributePath(field, params.ExpressionAttributeNames, prefix);
    } else {
      params.ExpressionAttributeNames[path] = field;
    }
    if (writeCondition instanceof Date) {
      writeCondition = serializeDate(writeCondition);
    }
    params.ExpressionAttributeValues[`:${prefix}`] = writeCondition ?? null;
    // No expected value: the attribute is absent, or null
    const condition =
      writeCondition === undefined || writeCondition === null
        ? `(attribute_not_exists(${path}) OR ${path} = :${prefix})`
        : `${path} = :${prefix}`;
    params.ConditionExpression = params.ConditionExpression
      ? `${params.ConditionExpression} AND ${condition}`
      : condition;
  }

  /**
   * Add the write condition of a collection item to the DynamoDB parameters: see `matchesItemCondition`
   * @param params - the DynamoDB parameters, with the collection as `#col`
   * @param key - the item key, for the error
   * @param index - the index of the item, undefined to append
   * @param field - the field of the item to check, undefined to compare the item itself
   * @param expected - the expected value, `undefined` or `null` for an absent field
   * @throws UpdateConditionFailError for the condition of an append: there is no item to check
   */
  protected setItemCondition(params: any, key: string, index: number | undefined, field: any, expected: any): void {
    if (!this.hasItemCondition(field, expected)) {
      return;
    }
    if (index === undefined) {
      throw new UpdateConditionFailError(key as any, String(field), expected);
    }
    const item = `#col[${index}]`;
    let path = item;
    if (field !== undefined && field !== null) {
      params.ExpressionAttributeNames["#field"] = String(field);
      path += ".#field";
    }
    params.ExpressionAttributeValues = {
      ...params.ExpressionAttributeValues,
      ":condValue": expected instanceof Date ? serializeDate(expected) : (expected ?? null)
    };
    params.ConditionExpression +=
      expected === undefined || expected === null
        ? ` AND attribute_exists(${item}) AND (attribute_not_exists(${path}) OR ${path} = :condValue)`
        : ` AND ${path} = :condValue`;
  }

  /**
   * Stored types of the items of this model that a condition expression can name
   * @param undetermined - whether to include the types which tell no model, null for an untyped item among them
   * @returns the types, undefined for a model without metadata
   */
  protected conditionTypes(undetermined: boolean = true): (string | null)[] | undefined {
    const ids = this.buildClassFilterIdentifiers();
    if (!ids) {
      return undefined;
    }
    const types = [...new Set([...ids, ...this.acceptedTypes(), ...this.tableRootAncestorTypes()])];
    return undetermined
      ? [...new Set([...types, ...this.undeterminedTypes(), null])]
      : types.filter(type => !this.typeResolver().isUndetermined(type));
  }

  /**
   * Restrict a write to an item of this model: the item of another model sharing the table is not found
   * @param params - the DynamoDB parameters
   * @param types - the stored types to accept, null for an untyped item, undefined for a model without metadata
   * @returns the parameters with the condition
   */
  protected withClassCondition(params: any, types: (string | null)[] | undefined): any {
    if (!types) {
      return params;
    }
    const conditions: string[] = [];
    const values: Record<string, string> = {};
    types.filter(type => type !== null).forEach((type, i) => (values[`:type${i}`] = type));
    // IN takes 100 operands
    const names = Object.keys(values);
    for (let i = 0; i < names.length; i += 100) {
      conditions.push(`#type IN (${names.slice(i, i + 100).join(", ")})`);
    }
    if (types.includes(null)) {
      conditions.push("attribute_not_exists(#type)");
    }
    return {
      ...params,
      ConditionExpression: `${params.ConditionExpression} AND (${conditions.join(" OR ")})`,
      ExpressionAttributeNames: { ...params.ExpressionAttributeNames, "#type": TYPE_ATTRIBUTE },
      // An empty map is refused
      ...(params.ExpressionAttributeValues || names.length
        ? { ExpressionAttributeValues: { ...params.ExpressionAttributeValues, ...values } }
        : {})
    };
  }

  /**
   * Restrict a write to the item of a key, never the one of another key stored under the same former string form
   * @param params - the DynamoDB parameters, `ConditionExpression` included
   * @param located - the key given by `writeAt()`
   * @returns the parameters with the condition
   */
  protected withKeyCondition(params: any, located: any): any {
    const fields = Object.entries(this.storedKeyFields(located));
    if (!fields.length) {
      return params;
    }
    return {
      ...params,
      ConditionExpression: [params.ConditionExpression, ...fields.map((_, i) => `#key${i} = :key${i}`)].join(" AND "),
      ExpressionAttributeNames: {
        ...params.ExpressionAttributeNames,
        ...Object.fromEntries(fields.map(([field], i) => [`#key${i}`, field]))
      },
      ExpressionAttributeValues: {
        ...params.ExpressionAttributeValues,
        ...Object.fromEntries(fields.map(([, value], i) => [`:key${i}`, value]))
      }
    };
  }

  /**
   * Run a write on the item of a key of this model, in one conditional request
   *
   * A condition expression cannot compare types without their case, as `belongsToModel` does: a refused write tells
   * the stored type, and is sent again for this very type when it is another form of a type of the model.
   * @param operation - the client method
   * @param located - the key given by `writeAt()`
   * @param build - the parameters, `ConditionExpression` included, for a stored type (undefined when not known)
   * @param refused - the error of a refused write
   * @param stored - the stored type when known, null for an untyped item
   * @param undetermined - false for a write giving its type to the item: the first request then refuses an item whose
   *   type tells no model, for `build` to keep it
   * @returns the DynamoDB response
   */
  protected async writeItem(
    operation: "put" | "update" | "delete",
    located: any,
    build: (stored?: string | null) => any,
    refused: () => Error,
    stored?: string | null,
    undetermined: boolean = true
  ): Promise<any> {
    const types = stored === undefined ? this.conditionTypes(undetermined) : [stored];
    const params = {
      ...this.withClassCondition(this.withKeyCondition(build(stored), located), types),
      ReturnValuesOnConditionCheckFailure: "ALL_OLD"
    };
    try {
      return await (this.client as any)[operation](params);
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) {
        throw err;
      }
      const item = (err as any).Item;
      const found = rawType(item) ?? null;
      if (item && types && !types.includes(found) && this.reachesRow(found ?? undefined)) {
        return this.writeItem(operation, located, build, refused, found);
      }
      throw refused();
    }
  }

  /**
   * Error of a refused write: the condition did not hold, or the item does not exist for this model
   * @param key - the item key
   * @param conditional - whether a write condition was given
   * @param field - the field checked
   * @param expected - the expected value
   * @returns the error
   */
  protected refusedWrite(key: string, conditional: boolean, field?: any, expected?: any): Error {
    return conditional
      ? new UpdateConditionFailError(key as any, field, expected)
      : new StoreNotFoundError(key as any, this.storeName);
  }

  /**
   * Build a document path expression for an attribute like `team.id`
   * @param attribute - the attribute path
   * @param names - expression attribute names to fill
   * @param prefix - placeholder prefix
   * @returns the path expression
   */
  protected attributePath(attribute: string, names: any, prefix: string): string {
    return attribute
      .split(".")
      .map((part, i) => {
        names[`#${prefix}${i}`] = part;
        return `#${prefix}${i}`;
      })
      .join(".");
  }

  /** @override */
  async get(primaryKey: any): Promise<any> {
    return this.readAt(primaryKey, located => this.readItem(located, false));
  }

  /** @override */
  protected async readEntry(located: any): Promise<any> {
    return this.readItem(located, true);
  }

  /**
   * One `BatchGetItem` per 100 keys
   * @override
   */
  async getMany(primaryKeys: any[]): Promise<any[]> {
    return this.getByGroups(
      primaryKeys,
      async keys => {
        const found = new Map<string, any>();
        let pending: Record<string, any>[] = keys.map(key => ({ [KEY_ATTRIBUTE]: key }));
        for (let attempt = 0; pending.length; attempt++) {
          if (attempt === BATCH_GET_ATTEMPTS) {
            throw new Error(`DynamoDB left ${pending.length} keys of '${this.table}' unread`);
          }
          if (attempt) {
            await sleep(BATCH_GET_DELAY * 2 ** (attempt - 1));
          }
          const res = await this.client.batchGet({ RequestItems: { [this.table]: { Keys: pending } } });
          for (const item of res.Responses?.[this.table] ?? []) {
            if (this.reachesRow(storedType(item))) {
              found.set(item[KEY_ATTRIBUTE], item);
            }
          }
          // A throttled table answers a part of the keys
          pending = res.UnprocessedKeys?.[this.table]?.Keys ?? [];
        }
        return found;
      },
      item => this.fromItem(item),
      { size: BATCH_GET_SIZE }
    );
  }

  /**
   * Read an item of this model
   * @param located - the key of the item
   * @param consistent - whether to see the last write, at twice the cost
   * @returns the model instance
   * @throws ModelNotFoundError when the item does not exist for this model
   */
  protected async readItem(located: any, consistent: boolean): Promise<any> {
    const key = this.getKey(located);
    const item = (
      await this.client.get({
        TableName: this.table,
        Key: { [KEY_ATTRIBUTE]: key },
        ...(consistent ? { ConsistentRead: true } : {})
      })
    ).Item;
    if (!item || !this.reachesRow(storedType(item))) {
      throw new ModelNotFoundError(String(key));
    }
    return this.fromItem(item);
  }

  /** @override */
  async exists(primaryKey: any): Promise<boolean> {
    return this.existsAt(primaryKey, async located => {
      const item = await this.readType(this.getKey(located), false);
      return item !== undefined && this.reachesRow(storedType(item));
    });
  }

  /** @override */
  async storedTypeAt(primaryKey: any): Promise<string | null | undefined> {
    const item = await this.readType(this.getKey(primaryKey), true);
    return item ? (rawType(item) ?? null) : undefined;
  }

  /** @override */
  async discardRow(primaryKey: any, type: string | null): Promise<void> {
    const params = {
      TableName: this.table,
      Key: { [KEY_ATTRIBUTE]: this.getKey(primaryKey) },
      ConditionExpression: "attribute_exists(#k)",
      ExpressionAttributeNames: { "#k": KEY_ATTRIBUTE }
    };
    try {
      await this.client.delete(this.withClassCondition(params, [type]));
    } catch (err) {
      // Another item took its place meanwhile
      if (!(err instanceof ConditionalCheckFailedException)) {
        throw err;
      }
    }
  }

  /**
   * Read the key and the type of an item
   * @param key - the item key
   * @param consistent - whether to read the last write
   * @returns the two attributes, undefined when the item does not exist
   */
  protected async readType(key: string, consistent: boolean): Promise<any | undefined> {
    return (
      await this.client.get({
        TableName: this.table,
        Key: { [KEY_ATTRIBUTE]: key },
        ProjectionExpression: "#k, #type",
        ExpressionAttributeNames: { "#k": KEY_ATTRIBUTE, "#type": TYPE_ATTRIBUTE },
        ConsistentRead: consistent
      })
    ).Item;
  }

  /** @override */
  async create(data: any, save: boolean = true): Promise<any> {
    // Build once so a generated primary key is kept (and not reset by an undefined one in data)
    const item = this.buildItem(data);
    if (save === false) {
      return item;
    }
    await this.createAt(item, async located => {
      const key = this.getKey(located);
      try {
        await this.client.put({
          TableName: this.table,
          Item: this.toItem(item, undefined, key),
          ConditionExpression: "attribute_not_exists(#k)",
          ExpressionAttributeNames: { "#k": KEY_ATTRIBUTE }
        });
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) {
          throw new AlreadyExistsError(key);
        }
        throw err;
      }
    });
    return item;
  }

  /** @override */
  async update(data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(data, async located => {
      const key = this.getKey(located);
      const refused = () => this.refusedWrite(key, Boolean(conditionField), conditionField, condition);
      const declared = this.declaredType(data);
      const build = (stored?: string | null) => {
        const params: any = {
          TableName: this.table,
          // Undefined: an item of the model gets the type of the object
          Item: this.toItem(data, stored === undefined ? undefined : (this.writtenType(stored, declared) ?? null), key),
          ConditionExpression: "attribute_exists(#k)",
          ExpressionAttributeNames: { "#k": KEY_ATTRIBUTE }
        };
        if (conditionField) {
          this.setWriteCondition(params, condition, conditionField);
        }
        return params;
      };
      let stored: string | null | undefined;
      if (!declared && this.conditionTypes()) {
        // Plain data (ModelRef.update) keeps the stored type: a write through a parent repository never re-types a
        // subclass item. A put replaces the whole item, so the type is read first and the write conditioned on it.
        const item = await this.readType(key, true);
        if (!item || !this.reachesRow(storedType(item))) {
          throw refused();
        }
        stored = rawType(item) ?? null;
      }
      await this.writeItem("put", located, build, refused, stored, false);
    });
  }

  /**
   * A nested value is written by its path, in one request: nothing else of its attribute is read or written. An update
   * expression refuses a path through a value that is not a map (missing, null, a text, a list): the item is then
   * read, and what is in the way written whole, on the condition that it still is not a map.
   * @override
   */
  async patch(primaryKey: any, data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const key = this.getKey(located);
      const refused = () => this.refusedWrite(key, Boolean(conditionField), conditionField, condition);
      const indexKeys = this.indexKeys();
      const all = itemWrites(data ?? {})
        .filter(({ path: [name] }) => name !== KEY_ATTRIBUTE && name !== TYPE_ATTRIBUTE && !this.pks.includes(name))
        .map(write =>
          (write.value === "" || write.value === null) && write.path.length === 1 && indexKeys.includes(write.path[0])
            ? { path: write.path, value: undefined }
            : write
        );
      let plan: { writes: PathWrite[]; replaced: string[][] } = { writes: all, replaced: [] };
      for (let attempt = 0; ; attempt++) {
        const params = this.patchParams(key, plan.writes, plan.replaced);
        // The Write Condition checks the value before writing
        if (conditionField) {
          this.setWriteCondition(params, condition, conditionField);
        }
        try {
          const res = await this.writeItem("update", located, () => params, refused);
          await this.rewriteLegacyType(located, res.Attributes?.[TYPE_ATTRIBUTE]);
          return;
        } catch (err) {
          const invalidPath = (err as any)?.name === "ValidationException";
          const wasRefused = err instanceof StoreNotFoundError || err instanceof UpdateConditionFailError;
          if (attempt === PATCH_ATTEMPTS || !(invalidPath || (wasRefused && plan.replaced.length))) {
            throw err;
          }
          const item = (
            await this.client.get({ TableName: this.table, Key: { [KEY_ATTRIBUTE]: key }, ConsistentRead: true })
          ).Item;
          if (!item) {
            throw refused();
          }
          const next = writesOn(all, item);
          // What was in the way still is: the write was refused for another reason
          if (wasRefused && JSON.stringify(next.replaced) === JSON.stringify(plan.replaced)) {
            throw err;
          }
          plan = next;
        }
      }
    });
  }

  /**
   * Build the update of an item for the writes of a patch
   * @param key - the item key
   * @param writes - the writes, none of them inside another one
   * @param replaced - the paths written whole, on the condition that they do not hold a map
   * @returns the DynamoDB parameters
   */
  protected patchParams(key: string, writes: PathWrite[], replaced: string[][]): any {
    const sets: string[] = [];
    const removes: string[] = [];
    const ExpressionAttributeValues: Record<string, unknown> = {};
    const ExpressionAttributeNames: Record<string, string> = { "#k": KEY_ATTRIBUTE };
    let count = 0;
    const named = (path: string[]) =>
      path
        .map(name => {
          ExpressionAttributeNames[`#a${++count}`] = name;
          return `#a${count}`;
        })
        .join(".");
    for (const { path, value } of writes) {
      const target = named(path);
      if (value === undefined) {
        removes.push(target);
      } else {
        sets.push(`${target} = :v${count}`);
        ExpressionAttributeValues[`:v${count}`] = value;
      }
    }
    const conditions = ["attribute_exists(#k)"];
    for (const path of replaced) {
      const target = named(path);
      conditions.push(`(attribute_not_exists(${target}) OR NOT attribute_type(${target}, :map))`);
      ExpressionAttributeValues[":map"] = "M";
    }
    const expression = [
      ...(sets.length ? ["SET " + sets.join(", ")] : []),
      ...(removes.length ? ["REMOVE " + removes.join(", ")] : [])
    ].join(" ");
    return {
      TableName: this.table,
      Key: { [KEY_ATTRIBUTE]: key },
      // Nothing to write: the condition is still checked
      ...(expression ? { UpdateExpression: expression } : {}),
      ConditionExpression: conditions.join(" AND "),
      // An empty one is refused
      ...(Object.keys(ExpressionAttributeValues).length ? { ExpressionAttributeValues } : {}),
      ExpressionAttributeNames,
      // The stored type, to rewrite a legacy one
      ReturnValues: "ALL_NEW"
    };
  }

  /**
   * Rewrite the stored type of an item to its current identifier when it is a legacy form of this model family
   *
   * DynamoDB cannot map a stored value in an update expression: the type returned by the update is rewritten by a
   * second update, conditioned on the type it replaces. Untyped, current and unknown types are left as they are.
   * @param located - the key given by `writeAt()`
   * @param stored - the stored `__type`
   */
  protected async rewriteLegacyType(located: any, stored: unknown): Promise<void> {
    if (typeof stored !== "string" || stored === "") {
      return;
    }
    const current = this.legacyTypeRewrites()[stored.toLowerCase()];
    if (!current || current === stored) {
      return;
    }
    try {
      const params = {
        TableName: this.table,
        Key: { [KEY_ATTRIBUTE]: this.getKey(located) },
        UpdateExpression: "SET #t = :current",
        ConditionExpression: "#t = :stored",
        ExpressionAttributeNames: { "#t": TYPE_ATTRIBUTE },
        ExpressionAttributeValues: { ":current": current, ":stored": stored }
      };
      await this.client.update(this.withKeyCondition(params, located));
    } catch (err) {
      // Rewritten or deleted meanwhile: nothing left to do
      if (!(err instanceof ConditionalCheckFailedException)) {
        throw err;
      }
    }
  }

  /** @override */
  async delete(primaryKey: any, conditionField?: any, condition?: any): Promise<void> {
    const deleted = this.writeAt(primaryKey, async located => {
      const key = this.getKey(located);
      const params: any = {
        TableName: this.table,
        Key: { [KEY_ATTRIBUTE]: key },
        ConditionExpression: "attribute_exists(#k)",
        ExpressionAttributeNames: { "#k": KEY_ATTRIBUTE }
      };
      if (conditionField) {
        this.setWriteCondition(params, condition, conditionField);
      }
      await this.writeItem(
        "delete",
        located,
        () => params,
        () => this.refusedWrite(key, Boolean(conditionField), conditionField, condition)
      );
    });
    await deleted.catch(err => {
      // Deleting a missing record is not an error
      if (conditionField || !(err instanceof StoreNotFoundError)) throw err;
    });
  }

  /**
   * Add the `@updatedAt` attribute of the model to a partial update, when the model tags one: the update is a
   * write of the item
   * @param params - the UpdateItem parameters, changed in place
   * @returns the parameters
   */
  protected withUpdateDate(params: any): any {
    const attribute = this.updatedAtAttribute();
    if (!attribute) {
      return params;
    }
    params.ExpressionAttributeNames["#updatedAt"] = attribute;
    params.ExpressionAttributeValues = { ...params.ExpressionAttributeValues, ":updatedAt": cleanObject(new Date()) };
    // One SET clause per expression: joined to the one the update already has
    params.UpdateExpression = params.UpdateExpression.startsWith("SET ")
      ? `${params.UpdateExpression}, #updatedAt = :updatedAt`
      : `${params.UpdateExpression} SET #updatedAt = :updatedAt`;
    return params;
  }

  /** @override */
  async removeAttribute(primaryKey: any, attribute: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const key = this.getKey(located);
      const ExpressionAttributeNames = { "#k": KEY_ATTRIBUTE };
      const params: any = {
        TableName: this.table,
        Key: { [KEY_ATTRIBUTE]: key },
        UpdateExpression: `REMOVE ${this.attributePath(String(attribute), ExpressionAttributeNames, "r")}`,
        ConditionExpression: "attribute_exists(#k)",
        ExpressionAttributeNames
      };
      if (conditionField) {
        this.setWriteCondition(params, condition, conditionField);
      }
      this.withUpdateDate(params);
      await this.writeItem(
        "update",
        located,
        () => params,
        () => this.refusedWrite(key, Boolean(conditionField), conditionField, condition)
      );
    });
  }

  /** @override */
  async compareAndSet(
    primaryKey: any,
    path: (string | number)[],
    expected: string,
    value: string
  ): Promise<boolean | undefined> {
    const names: Record<string, string> = {};
    const target = path.reduce<string>((expression, segment, i) => {
      if (typeof segment === "number") {
        if (!Number.isInteger(segment) || segment < 0) {
          throw new WebdaError.BadRequest(`Invalid array index segment: ${segment}`);
        }
        return `${expression}[${segment}]`;
      }
      names[`#p${i}`] = segment;
      return expression ? `${expression}.#p${i}` : `#p${i}`;
    }, "");
    return this.setAt(primaryKey, async located => {
      const key = this.getKey(located);
      const refused = this.refusedWrite(key, false);
      try {
        await this.writeItem(
          "update",
          located,
          () => ({
            TableName: this.table,
            Key: { [KEY_ATTRIBUTE]: key },
            UpdateExpression: `SET ${target} = :value`,
            ConditionExpression: `${target} = :expected`,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: { ":value": value, ":expected": expected }
          }),
          () => refused
        );
        return true;
      } catch (err) {
        if (err === refused) {
          return false;
        }
        throw err;
      }
    });
  }

  /** @override */
  async incrementAttributes(primaryKey: any, info: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const key = this.getKey(located);
      const entries: Array<{ property: string; value: number }> = Array.isArray(info)
        ? info.map((e: any) =>
            typeof e === "string" ? { property: e, value: 1 } : { property: e.property, value: e.value ?? 1 }
          )
        : Object.entries(info).map(([property, value]) => ({ property: String(property), value: value as number }));
      if (!entries.length) {
        return;
      }
      const names = entries.map(({ property }) => property).join(", ");
      if (entries.some(({ value }) => typeof value !== "number")) {
        throw new NotANumberError(names);
      }
      const refused = this.refusedWrite(key, Boolean(conditionField), conditionField, condition);
      // DynamoDB adds to a number or to an attribute that is not there, and refuses any other value
      let over: unknown[] = entries.map(() => undefined);
      let again = false;
      for (let attempt = 0; ; attempt++) {
        const ExpressionAttributeNames: Record<string, string> = { "#k": KEY_ATTRIBUTE };
        const ExpressionAttributeValues: Record<string, any> = {};
        const conditions = ["attribute_exists(#k)"];
        const clauses: { ADD: string[]; SET: string[] } = { ADD: [], SET: [] };
        entries.forEach((p, i) => {
          const path = this.attributePath(p.property, ExpressionAttributeNames, `a${i}_`);
          ExpressionAttributeValues[`:v${i}`] = p.value;
          if (over[i] === null) {
            // A stored null counts from zero: it is replaced, as long as it is still there
            clauses.SET.push(`${path} = :v${i}`);
            conditions.push(`attribute_type(${path}, :null)`);
            ExpressionAttributeValues[":null"] = "NULL";
          } else {
            clauses.ADD.push(`${path} :v${i}`);
          }
        });
        const params: any = {
          TableName: this.table,
          Key: { [KEY_ATTRIBUTE]: key },
          UpdateExpression: clauses.SET.length ? `SET ${clauses.SET.join(", ")}` : "",
          ConditionExpression: conditions.join(" AND "),
          ExpressionAttributeValues,
          ExpressionAttributeNames
        };
        if (conditionField) {
          this.setWriteCondition(params, condition, conditionField);
        }
        this.withUpdateDate(params);
        if (clauses.ADD.length) {
          params.UpdateExpression = `${params.UpdateExpression} ADD ${clauses.ADD.join(", ")}`.trim();
        }
        try {
          await this.writeItem(
            "update",
            located,
            () => params,
            () => refused
          );
          return;
        } catch (err: any) {
          const raced = err === refused && over.includes(null);
          if ((err?.name !== "ValidationException" && !raced) || attempt >= 3) {
            throw err;
          }
          const { Item } = await this.client.get({
            TableName: this.table,
            Key: { [KEY_ATTRIBUTE]: key },
            ConsistentRead: true
          });
          const stored = entries.map(({ property }) =>
            property.split(".").reduce((value: any, name) => value?.[name], Item)
          );
          if (stored.some(value => value !== undefined && value !== null && typeof value !== "number")) {
            throw new NotANumberError(names);
          }
          // The same write is sent once more: a null another write replaced since, by the number it would now add to
          const same = stored.every((value, i) => (value === null) === (over[i] === null));
          if (same && !raced && again) {
            throw err;
          }
          again = same;
          over = stored;
        }
      }
    });
  }

  /** @override */
  async upsertItemToCollection(
    primaryKey: any,
    collection: any,
    item: any,
    index?: number,
    itemWriteConditionField?: any,
    itemWriteCondition?: any
  ): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const key = this.getKey(located);
      const prop = String(collection);
      const ExpressionAttributeNames: any = { "#k": KEY_ATTRIBUTE, "#col": prop };
      const ExpressionAttributeValues: any = {};
      const params: any = {
        TableName: this.table,
        Key: { [KEY_ATTRIBUTE]: key },
        ConditionExpression: "attribute_exists(#k)",
        ExpressionAttributeNames,
        ExpressionAttributeValues
      };
      if (index === undefined) {
        params.UpdateExpression = "SET #col = list_append(if_not_exists(#col, :empty_list), :item)";
        ExpressionAttributeValues[":item"] = [cleanObject(item)];
        ExpressionAttributeValues[":empty_list"] = [];
      } else {
        if (!/^\d+$/.test(String(index))) {
          throw new Error("Invalid collection index");
        }
        params.UpdateExpression = `SET #col[${index}] = :item`;
        ExpressionAttributeValues[":item"] = cleanObject(item);
      }
      this.setItemCondition(params, key, index, itemWriteConditionField, itemWriteCondition);
      this.withUpdateDate(params);
      const conditional = this.hasItemCondition(itemWriteConditionField, itemWriteCondition);
      const refused = () => this.refusedWrite(key, conditional, itemWriteConditionField, itemWriteCondition);
      try {
        await this.writeItem("update", located, () => params, refused);
      } catch (err: any) {
        // The collection does not exist
        throw err.name === "ValidationException" ? refused() : err;
      }
    });
  }

  /** @override */
  async deleteItemFromCollection(
    primaryKey: any,
    collection: any,
    index: number,
    itemWriteConditionField?: any,
    itemWriteCondition?: any
  ): Promise<void> {
    if (!/^\d+$/.test(String(index))) {
      throw new Error("Invalid collection index");
    }
    await this.writeAt(primaryKey, async located => {
      const key = this.getKey(located);
      const ExpressionAttributeNames: any = { "#k": KEY_ATTRIBUTE, "#col": String(collection) };
      const params: any = {
        TableName: this.table,
        Key: { [KEY_ATTRIBUTE]: key },
        UpdateExpression: `REMOVE #col[${index}]`,
        ConditionExpression: "attribute_exists(#k)",
        ExpressionAttributeNames
      };
      this.setItemCondition(params, key, index, itemWriteConditionField, itemWriteCondition);
      this.withUpdateDate(params);
      const conditional = this.hasItemCondition(itemWriteConditionField, itemWriteCondition);
      const refused = () => this.refusedWrite(key, conditional, itemWriteConditionField, itemWriteCondition);
      try {
        await this.writeItem("update", located, () => params, refused);
      } catch (err: any) {
        // The collection does not exist
        throw err.name === "ValidationException" ? refused() : err;
      }
    });
  }

  /**
   * Translate a WebdaQL query into a DynamoDB scan or query
   *
   * A query on the hash key or on a global index hash key with `=` uses a DynamoDB Query,
   * anything else is a Scan. The part of the expression DynamoDB cannot evaluate is
   * returned in `filter` and must be applied on the results.
   *
   * @see https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Query.html
   * @see https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/GSI.html
   * One request is sent: the page can hold fewer items than the LIMIT, or none, and have a next one. It can hold more
   * too, `tokens` then tells where to continue after any of them.
   * @param query - the parsed query
   * @param round - how many pages were read before this one for the same query: the pages grow
   * @returns the items and the residual filter
   */
  async find(query: WebdaQL.Query, round: number = 0): Promise<DynamoFindResult<InstanceType<T>>> {
    let scan = true;
    let IndexName: string | undefined = undefined;
    const limit = query.limit || 1000;
    // We could use PartQL but localstack is not compatible
    const filter: WebdaQL.AndExpression = new WebdaQL.AndExpression([]);
    let KeyConditionExpression = "";
    const expressionAttributeValues: Record<string, any> = {};
    const FilterExpression: string[] = [];
    const expressionAttributeNames: Record<string, string> = {};
    let indexNode: WebdaQL.ComparisonExpression | undefined;
    // Only an ORDER BY that DynamoDB applies comes here, see sortsNatively
    const sortOrder = query.orderBy?.[0]?.direction ?? "ASC";
    let sorted = false;

    let processingExpression: WebdaQL.AndExpression;
    if (!(query.filter instanceof WebdaQL.AndExpression)) {
      processingExpression = new WebdaQL.AndExpression([query.filter]);
    } else {
      processingExpression = query.filter;
    }
    // A FALSE conjunct matches nothing: do not hit DynamoDB (never fail open)
    if (processingExpression.children.some(c => c instanceof WebdaQL.BooleanExpression && !c.value)) {
      return { results: [], tokens: [], filter, continuationToken: undefined };
    }
    // A TRUE conjunct is neutral
    processingExpression = new WebdaQL.AndExpression(
      processingExpression.children.filter(c => !(c instanceof WebdaQL.BooleanExpression))
    );

    // Search for the index
    const keyCondition = this.keyCondition(processingExpression);
    if (keyCondition) {
      // Query not scan
      scan = false;
      IndexName = keyCondition.index;
      indexNode = keyCondition.node;
      KeyConditionExpression = `#k0 = :k0`;
      expressionAttributeNames[`#k0`] = indexNode.attribute[0];
      expressionAttributeValues[`:k0`] = indexNode.value;
    }
    let count = 1;
    // Build the Query/Filter
    processingExpression.children.forEach(child => {
      if (child === indexNode) {
        return;
      }
      // Only work on Comparison Node for now
      if (child instanceof WebdaQL.ComparisonExpression) {
        let operator: string = child.operator;
        // DynamoDB does not manage LIKE
        if (child.operator === "LIKE") {
          filter.children.push(child);
          return;
        }
        // != is <> in Dynamo
        if (operator === "!=") {
          operator = "<>";
        }
        // DynamoDB does not allow more than 100 items in IN
        if (child.operator === "IN" && (<any[]>child.value).length > 100) {
          filter.children.push(child);
          return;
        }
        // A filter expression refuses a key of the request: any other condition on it is applied on the results
        if (indexNode && child.attribute.length === 1 && child.attribute[0] === indexNode.attribute[0]) {
          filter.children.push(child);
          return;
        }
        const isSortKey =
          IndexName && child.attribute.length === 1 && this.globalIndexes[IndexName].sort === child.attribute[0];
        // A key condition takes one comparison of the sort key, and refuses an empty text; a filter expression takes
        // none
        if (isSortKey && (sorted || child.value === "" || !["=", "<", "<=", ">", ">="].includes(child.operator))) {
          filter.children.push(child);
          return;
        }

        // Subfields like team.id needs to be #a1.#a2
        const attr = `a${count++}`;
        let fullAttr = `#${attr}`;
        child.attribute.slice(1).forEach(v => {
          const subAttr = `#a${count++}`;
          fullAttr += `.${subAttr}`;
          expressionAttributeNames[subAttr] = v;
        });
        expressionAttributeNames[`#${attr}`] = child.attribute[0];

        // IS NULL matches a missing attribute or one stored with the NULL type (JS null).
        if (child.operator === "IS NULL" || child.operator === "IS NOT NULL") {
          expressionAttributeValues[`:${attr}`] = "NULL";
          FilterExpression.push(
            child.operator === "IS NULL"
              ? `(attribute_not_exists(${fullAttr}) OR attribute_type(${fullAttr}, :${attr}))`
              : `(attribute_exists(${fullAttr}) AND NOT attribute_type(${fullAttr}, :${attr}))`
          );
          return;
        }

        let valueExpression = `:${attr}`;

        if (child.operator === "IN") {
          // Need to follow `a IN (b, c, d)
          valueExpression = "(" + valueExpression;
          expressionAttributeValues[`:${attr}`] = (<any[]>child.value)[0];
          (<any[]>child.value).slice(1).forEach(v => {
            const subAttr = `:a${count++}`;
            valueExpression += `, ${subAttr}`;
            expressionAttributeValues[subAttr] = v;
          });
          valueExpression += ")";
        } else {
          // For all other just give the value
          expressionAttributeValues[`:${attr}`] = child.value;
        }

        // Manage CONTAINS
        if (child.operator === "CONTAINS") {
          // `contains` alone also matches a text holding the value
          const listType = `:a${count++}`;
          expressionAttributeValues[listType] = "L";
          FilterExpression.push(`(attribute_type(${fullAttr}, ${listType}) AND contains(${fullAttr}, :${attr}))`);
          return;
        }

        // If this is a sort key
        if (isSortKey) {
          // Sort key
          KeyConditionExpression += ` AND ${fullAttr} ${operator} ${valueExpression}`;
          sorted = true;
          return;
        }
        if (child.operator === "!=") {
          // `<>` alone also matches an attribute that is missing or stored with the NULL type
          const nullType = `:a${count++}`;
          expressionAttributeValues[nullType] = "NULL";
          FilterExpression.push(
            `(${fullAttr} <> ${valueExpression} AND attribute_exists(${fullAttr}) AND NOT attribute_type(${fullAttr}, ${nullType}))`
          );
          return;
        }
        // Otherwise fallback to normal Filter
        FilterExpression.push(`${fullAttr} ${operator} ${valueExpression}`);
      } else {
        filter.children.push(child);
      }
    });

    const ExpressionAttributeNames = Object.keys(expressionAttributeNames).length
      ? expressionAttributeNames
      : undefined;
    const ExpressionAttributeValues = Object.keys(expressionAttributeValues).length
      ? expressionAttributeValues
      : undefined;
    const ExclusiveStartKey = query.continuationToken ? startKey(query.continuationToken) : undefined;
    const params = {
      TableName: this.table,
      ExclusiveStartKey,
      FilterExpression: FilterExpression.length ? FilterExpression.join(" AND ") : undefined,
      ExpressionAttributeNames,
      ExpressionAttributeValues
    };
    // DynamoDB applies Limit to the items it reads, before the filter: with a filter, a page of the size wanted would
    // be one request per item
    const filtered = FilterExpression.length > 0 || filter.children.length > 0;
    let Limit = filtered || round > 0 ? Math.max(limit, Math.min(FILTERED_PAGE * 10 ** round, MAX_PAGE)) : limit;
    const budget = scanBudget();
    if (budget) {
      Limit = Math.max(1, Math.min(Limit, budget.limits.maxItems - budget.used));
    }
    // Scan if not primary key was provided
    const result: ScanCommandOutput | QueryCommandOutput = scan
      ? await this.client.scan({ ...params, Limit })
      : await this.client.query({
          ...params,
          IndexName,
          KeyConditionExpression,
          Limit,
          ScanIndexForward: sortOrder === "ASC"
        });
    budget?.take(result.ScannedCount ?? result.Items!.length);
    // Restricted to this model from the stored type (Webda 3 forms included), before hydration
    const items = result.Items!.filter(c => this.belongsToModel(storedType(c)));
    const index = IndexName ? this.globalIndexes[IndexName] : undefined;
    const keys = [KEY_ATTRIBUTE, index?.key, index?.sort].filter(name => name !== undefined);
    return {
      // Before hydration, which may change the item
      tokens: items.map(item => pageToken(Object.fromEntries(keys.map(name => [name, item[name]])))),
      results: items.map(c => this.fromItem(c)),
      filter,
      continuationToken: result.LastEvaluatedKey ? pageToken(result.LastEvaluatedKey) : undefined
    };
  }

  /**
   * The condition a request reads the items of one key with: an `=` on the hash key of the table, or of a global index
   *
   * An item without the sort key of a global index is not in that index. The index is read only when the filter also
   * compares its sort key, which no such item matches: any other query on its hash key is a Scan.
   * @param filter - the filter of the query
   * @returns the condition and the index it reads, undefined when the query is a Scan
   */
  protected keyCondition(
    filter: WebdaQL.Expression
  ): { node: WebdaQL.ComparisonExpression; index?: string } | undefined {
    const children = filter instanceof WebdaQL.AndExpression ? filter.children : [filter];
    for (const child of children) {
      // A key is never an empty string
      if (
        !(child instanceof WebdaQL.ComparisonExpression) ||
        child.operator !== "=" ||
        child.attribute.length !== 1 ||
        child.value === ""
      ) {
        continue;
      }
      const compared = (sort: string) =>
        children.some(
          other =>
            other instanceof WebdaQL.ComparisonExpression &&
            other.operator !== "IS NULL" &&
            other.attribute.length === 1 &&
            other.attribute[0] === sort
        );
      const indexes = Object.entries(this.globalIndexes)
        .filter(([, { key, sort }]) => key === child.attribute[0] && (sort === undefined || compared(sort)))
        .map(([name, { sort }]) => ({ name, sort }));
      // The one whose sort key is compared takes the comparison as a key condition, and sorts
      const index = (indexes.filter(({ sort }) => sort !== undefined).pop() ?? indexes.pop())?.name;
      if (index || child.attribute[0] === KEY_ATTRIBUTE) {
        return { node: child, index };
      }
    }
    return undefined;
  }

  /**
   * Whether DynamoDB returns the results of a query in its order: without ORDER BY, or with the sort key of the global
   * index the query reads, alone
   *
   * Any other ORDER BY is applied here, on every match (see {@link MemoryRepository.sortedPage}): it is never skipped.
   * @param query - the parsed query
   * @returns true when DynamoDB sorts
   */
  protected sortsNatively(query: WebdaQL.Query): boolean {
    if (!query.orderBy?.length) {
      return true;
    }
    const index = this.keyCondition(query.filter)?.index;
    return (
      query.orderBy.length === 1 && index !== undefined && this.globalIndexes[index].sort === query.orderBy[0].field
    );
  }

  /**
   * Read every match of a query, in any order
   * @param query - the parsed query
   * @returns the matches
   * @throws ScanLimitError when the query of a client matches more than its scan budget reads
   */
  protected async findAll(query: WebdaQL.Query): Promise<InstanceType<T>[]> {
    const results: InstanceType<T>[] = [];
    const budget = scanBudget();
    const steps = WebdaQL.evaluationBudget();
    let continuationToken: string | undefined;
    let round = 0;
    do {
      const page = await this.find(
        { ...query, filter: query.filter, orderBy: undefined, limit: MAX_PAGE, continuationToken } as WebdaQL.Query,
        round++
      );
      results.push(...page.results.filter(item => page.filter.eval(item, steps)));
      continuationToken = page.continuationToken;
      if (continuationToken && budget?.exhausted) {
        throw new ScanLimitError(`ORDER BY on more than ${budget.limits.maxItems} objects`);
      }
    } while (continuationToken);
    return results;
  }

  /**
   * Delete in bulk: the generic fallback (matching keys collected up to LIMIT, then deleted one by one with
   * this repository's `delete`), no per-object event. A native DynamoDB batch write is a follow-up.
   * @override
   */
  async deleteMany(statement: string | WebdaQL.Query, params?: WebdaQL.QueryParameters): Promise<number> {
    return this.deleteManyByKey(statement, params);
  }

  /**
   * Update in bulk: the generic fallback (matching keys collected up to LIMIT, then patched one by one with
   * this repository's `patch`), no per-object event. A native DynamoDB batch write is a follow-up.
   * @override
   */
  async updateMany(statement: string | WebdaQL.Query, params?: WebdaQL.QueryParameters): Promise<number> {
    return this.updateManyByKey(statement, params);
  }

  /**
   * Query the table
   *
   * Pages are retrieved until the limit is reached, applying the part of the
   * filter that DynamoDB cannot evaluate and restricting to the model hierarchy. For the query of a client, it also
   * ends when its `scanBudget()` is spent: the results are then fewer than the limit, with a token to continue.
   * @override
   * @param query - the WebdaQL query
   * @returns the results and the continuation token
   */
  async query(query: string | any): Promise<{ results: InstanceType<T>[]; continuationToken?: string }> {
    // A query object built or changed by code goes back through the grammar before reaching the backend
    const parsed: WebdaQL.Query = typeof query === "string" ? WebdaQL.parse(query) : WebdaQL.normalizeQuery(query);
    // DELETE / UPDATE go to deleteMany / updateMany; a field list is not a projection here
    WebdaQL.assertFilterQuery(parsed);
    if (!this.sortsNatively(parsed)) {
      return this.sortedPage(parsed as any, () => this.findAll(parsed));
    }
    const limit = parsed.limit ?? 1000;
    if (limit === 0) {
      return { results: [], continuationToken: undefined };
    }
    const results: InstanceType<T>[] = [];
    const budget = scanBudget();
    const steps = WebdaQL.evaluationBudget();
    let continuationToken = parsed.continuationToken;
    let round = 0;
    do {
      const page = await this.find(
        { ...parsed, filter: parsed.filter, limit: limit - results.length, continuationToken } as WebdaQL.Query,
        round++
      );
      continuationToken = page.continuationToken;
      for (const [i, item] of page.results.entries()) {
        if (!page.filter.eval(item, steps)) {
          continue;
        }
        results.push(item);
        if (results.length >= limit) {
          // The items after the last one returned are for the next page
          if (i < page.results.length - 1) {
            continuationToken = page.tokens[i];
          }
          break;
        }
      }
    } while (results.length < limit && continuationToken && !budget?.exhausted);
    return { results, continuationToken };
  }

  /**
   * Iterate over the query results
   * @override
   * @param query - the WebdaQL query
   */
  async *iterate(query: string): AsyncGenerator<InstanceType<T>, any, any> {
    const parsed: WebdaQL.Query = WebdaQL.parse(query);
    WebdaQL.assertFilterQuery(parsed);
    if (!parsed.limit) {
      parsed.limit = 100;
    }
    do {
      const res = await this.query(parsed);
      for (const item of res.results) {
        yield item;
      }
      parsed.continuationToken = res.continuationToken;
    } while (parsed.continuationToken);
  }

  /**
   * Delete all items from the table (used in tests)
   */
  async __clean(): Promise<void> {
    let ExclusiveStartKey: Record<string, any> | undefined;
    do {
      const result = await this.client.scan({
        TableName: this.table,
        Limit: this.scanPage,
        ExclusiveStartKey
      });
      await Promise.all(
        (result.Items ?? []).map(item =>
          this.client.delete({ TableName: this.table, Key: { [KEY_ATTRIBUTE]: item[KEY_ATTRIBUTE] } })
        )
      );
      ExclusiveStartKey = result.LastEvaluatedKey;
    } while (ExclusiveStartKey);
  }
}

/**
 * DynamoStore handles the DynamoDB
 *
 * Parameters:
 *   accessKeyId: '' // try WEBDA_AWS_KEY env variable if not found
 *   secretAccessKey: '' // try WEBDA_AWS_SECRET env variable if not found
 *   table: ''
 *   region: ''
 *
 * The table must have a `uuid` string hash key
 *
 * @WebdaModda
 */
export class DynamoStore<K extends DynamoStoreParameters = DynamoStoreParameters>
  extends Store<K>
  implements CloudFormationContributor, MigratableStore
{
  /**
   * Client
   */
  _client: DynamoDBDocument;

  /**
   * Client that {@link _client} sends its commands with
   */
  protected dynamodb: DynamoDBClient;

  /**
   * Create the AWS client
   * @returns this
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => {
      const client = new DynamoDBClient(getAWSClientConfig(params));
      this.dynamodb = client;
      this._client = DynamoDBDocument.from(client, {
        marshallOptions: {
          removeUndefinedValues: true,
          convertClassInstanceToMap: true
        }
      });
      return () => client.destroy();
    });
    return this;
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    this.dynamodb?.destroy();
    await super.stop();
  }

  /**
   * Copy one DynamoDB table to another
   *
   * @param output - worker output to report progress
   * @param source - source table
   * @param target - target table
   */
  static async copyTable(output: WorkerOutput, source: string, target: string): Promise<void> {
    const db = new DynamoDB({});
    let ExclusiveStartKey: Record<string, AttributeValue> | undefined;
    const props = await db.describeTable({
      TableName: source
    });
    output.startProgress("copyTable", props.Table!.ItemCount!, `Copying ${source} to ${target}`);
    do {
      const info = await db.scan({
        TableName: source,
        ExclusiveStartKey
      });
      do {
        const items: Record<string, AttributeValue>[] = [];
        while (info.Items!.length && items.length < 25) {
          items.push(info.Items!.shift()!);
        }
        if (!items.length) {
          break;
        }
        await db.batchWriteItem({
          RequestItems: {
            [target]: items.map(Item => ({
              PutRequest: { Item }
            }))
          }
        });
        output.incrementProgress(items.length, "copyTable");
      } while (true);
      ExclusiveStartKey = info.LastEvaluatedKey;
    } while (ExclusiveStartKey);
  }

  /**
   * Resolve the table name for a given model class
   *
   * `tables[identifier]` overrides the default `table`
   * @param model - the model class
   * @returns the table name
   */
  resolveTable(model: ModelClass): string {
    const meta = useModelMetadata(model);
    return (meta && this.parameters.tables?.[meta.Identifier]) || this.parameters.table;
  }

  /**
   * Build the DynamoRepository for a model
   *
   * The result is cached per model class
   * @param model - the model class
   * @returns a repository backed by this store's DynamoDB table
   */
  @InstanceCache()
  getRepository<T extends ModelClass>(model: T): Repository<T> {
    const meta = useModelMetadata(model);
    const inner = new DynamoRepository<T>(
      model,
      meta.PrimaryKey,
      () => this._client,
      this.resolveTable(model),
      this.parameters.globalIndexes,
      this.parameters.scanPage,
      this.getName(),
      meta.PrimaryKeySeparator
    );
    // Wrap in EventRepository so typed CRUD events fire; consumers reach them
    // via useRepository(model).on(...).
    // Untyped items of a shared table belong to the first model of the store stored in it
    return new EventRepository<T>(model, meta.PrimaryKey, inner, meta.PrimaryKeySeparator).setTableRoot(
      this.tableRootOf(inner.getTable())
    ) as unknown as Repository<T>;
  }

  /**
   * The model owning the untyped items of a table: the first model of `models` stored in it
   * @param table - the table name
   * @returns the model, undefined when no configured model is stored in it
   */
  protected tableRootOf(table: string): ModelClass | undefined {
    // StoreParameters.load always sets models
    for (const identifier of this.parameters.models!) {
      let model: ModelClass | undefined;
      try {
        model = useModel(identifier);
      } catch {
        continue;
      }
      if (model && this.resolveTable(model) === table) {
        return model;
      }
    }
    return undefined;
  }

  /**
   * Every table of the store (`table` and the `tables` overrides), each with the model owning its untyped items
   * @override
   */
  getRawTables(): RawTable[] {
    // DynamoStoreParameters.load refuses a store without table
    const names = new Set<string>([this.parameters.table]);
    for (const repo of this.getRepositories()) {
      names.add(repo.getTable());
    }
    return [...names].map(name => ({
      name,
      root: this.tableRootOf(name),
      models: this.getServedModels().filter(model => this.resolveTable(model) === name)
    }));
  }

  /**
   * Refuse a table this store does not manage
   * @param table - the table name
   */
  protected checkRawTable(table: string): void {
    if (!this.getRawTables().some(t => t.name === table)) {
      throw new Error(`Unknown table ${table} in store ${this.getName()}`);
    }
  }

  /**
   * One scan page, the token is the key of the last item: DynamoDB resumes a scan after it
   * @override
   */
  async rawPages(table: string, batchSize: number, token?: string): Promise<RawPage> {
    this.checkRawTable(table);
    const res = await this._client.scan({
      TableName: table,
      Limit: batchSize,
      ExclusiveStartKey: token === undefined ? undefined : { [KEY_ATTRIBUTE]: token }
    });
    const rows = (res.Items ?? []).map(data => ({ table, key: String(data[KEY_ATTRIBUTE]), data }));
    return {
      rows,
      continuationToken: res.LastEvaluatedKey ? String(res.LastEvaluatedKey[KEY_ATTRIBUTE]) : undefined
    };
  }

  /**
   * Set top-level attributes of the item: one update, no read
   * @override
   */
  async rawPatch(table: string, key: string, patch: RawPatch): Promise<void> {
    this.checkRawTable(table);
    const sets: string[] = [];
    const ExpressionAttributeNames: Record<string, string> = { "#k": KEY_ATTRIBUTE };
    const ExpressionAttributeValues: Record<string, any> = {};
    Object.entries(patch)
      .filter(([attr]) => attr !== KEY_ATTRIBUTE)
      .forEach(([attr, value], i) => {
        sets.push(`#a${i} = :v${i}`);
        ExpressionAttributeNames[`#a${i}`] = attr;
        ExpressionAttributeValues[`:v${i}`] = value;
      });
    if (!sets.length) {
      return;
    }
    try {
      await this._client.update({
        TableName: table,
        Key: { [KEY_ATTRIBUTE]: key },
        UpdateExpression: `SET ${sets.join(", ")}`,
        ConditionExpression: "attribute_exists(#k)",
        ExpressionAttributeNames,
        ExpressionAttributeValues
      });
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) {
        throw new RawRowNotFound(key);
      }
      throw err;
    }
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
   * Return the underlying DynamoRepository for each model this store manages
   * @returns the repositories
   */
  getRepositories(): DynamoRepository<any>[] {
    const repos: DynamoRepository<any>[] = [];
    for (const modelId of Object.keys(this._modelsHierarchy ?? {})) {
      let model: ModelClass | undefined;
      try {
        model = useModel(modelId);
      } catch {
        continue;
      }
      /* v8 ignore start */
      if (!model) {
        continue;
      }
      /* v8 ignore stop */
      const repo: any = this.getRepository(model);
      repos.push((repo.repository ?? repo) as DynamoRepository<any>);
    }
    return repos;
  }

  /**
   * IAM policy required by the store
   * @param accountId - AWS account id
   * @returns the policy statement
   */
  getARNPolicy(accountId: string) {
    const region = this.parameters.region || "us-east-1";
    const tables = new Set([this.parameters.table, ...Object.values(this.parameters.tables ?? {})]);
    return {
      Sid: this.constructor.name + this.getName(),
      Effect: "Allow",
      Action: [
        "dynamodb:BatchGetItem",
        "dynamodb:BatchWriteItem",
        "dynamodb:DeleteItem",
        "dynamodb:GetItem",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:PutItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "dynamodb:UpdateItem"
      ],
      Resource: [...tables].flatMap(table => {
        const base = "arn:aws:dynamodb:" + region + ":" + accountId + ":table/" + table;
        return this.parameters.globalIndexes && Object.keys(this.parameters.globalIndexes).length > 0
          ? [base, `${base}/index/*`]
          : [base];
      })
    };
  }

  /**
   * Delete all items from the managed tables (used in tests)
   */
  async __clean() {
    const done = new Set<string>();
    for (const repo of this.getRepositories()) {
      if (done.has(repo.getTable())) {
        continue;
      }
      done.add(repo.getTable());
      await repo.__clean();
    }
  }

  /**
   * CloudFormation resources for the table
   * @param deployer - the deployer requesting the resources
   * @returns the resources
   */
  getCloudFormation(deployer: CloudFormationDeployerInfo) {
    if (this.parameters.CloudFormationSkip) {
      return {};
    }
    const resources: Record<string, any> = {};
    this.parameters.CloudFormation = this.parameters.CloudFormation || {};
    this.parameters.CloudFormation.Table = this.parameters.CloudFormation.Table || {};
    const KeySchema = this.parameters.CloudFormation.KeySchema || [{ KeyType: "HASH", AttributeName: KEY_ATTRIBUTE }];
    const AttributeDefinitions = this.parameters.CloudFormation.AttributeDefinitions || [];
    this.parameters.CloudFormation.Table.BillingMode =
      this.parameters.CloudFormation.Table.BillingMode || "PAY_PER_REQUEST";
    AttributeDefinitions.push({ AttributeName: KEY_ATTRIBUTE, AttributeType: "S" });
    resources[this.getName() + "DynamoTable"] = {
      Type: "AWS::DynamoDB::Table",
      Properties: {
        ...this.parameters.CloudFormation.Table,
        TableName: this.parameters.table,
        KeySchema,
        AttributeDefinitions,
        Tags: deployer.getDefaultTags(this.parameters.CloudFormation.Table.Tags)
      }
    };
    // Add any Other resources with prefix of the service
    return resources;
  }
}

export default DynamoStore;
