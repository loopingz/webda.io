import {
  AlreadyExistsError,
  Command,
  RawRowNotFound,
  EventRepository,
  InstanceCache,
  MemoryRepository,
  ModelNotFoundError,
  NotANumberError,
  scanBudget,
  ScanLimitError,
  SecretString,
  Store,
  StoreNotFoundError,
  StoreParameters,
  UNTYPED,
  InvalidPageTokenError,
  keyToken,
  readPageToken,
  UpdateConditionFailError,
  useModelMetadata,
  ServiceParameters,
  foldPaths,
  readPatch,
  withStoredForm
} from "@webda/core";
import type {
  CountResult,
  MigratableStore,
  ModelClass,
  RawPage,
  RawPatch,
  RawTable,
  Repository,
  StoredTypeCounts
} from "@webda/core";
import * as WebdaQL from "@webda/ql";
import { BSON, Collection, Db, DbOptions, Document, MongoClient } from "mongodb";

/**
 * MongoDB store parameters
 */
export class MongoParameters extends StoreParameters {
  /**
   * Contains the URL to Mongo Server
   *
   * Will try to use WEBDA_MONGO_URL environment variable if not defined
   *
   * Can be encrypted with `webda config encrypt`
   */
  mongoUrl?: string | SecretString;
  /**
   * Additional options for Mongo connetion
   *
   * Should be typed with MongoClientOptions but not available due to bug in ts-json-schema-generator
   * https://docs.mongodb.com/manual/reference/connection-string
   *
   * Can be encrypted with `webda config encrypt`
   * @secret auth.password,tlsCertificateKeyFilePassword
   * @default {}
   */
  options?: any;
  /**
   * Which collection to use
   *
   * All the models managed by the store share this collection, the `__type`
   * field is used to differentiate them
   */
  collection: string;
  /**
   * Database to use, default to the one defined in the URL
   */
  database?: string;
  /**
   * Mongo Database Options
   *
   * @see https://www.npmjs.com/package/mongodb
   */
  databaseOptions?: DbOptions;

  /**
   * @override
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.mongoUrl ??= process.env["WEBDA_MONGO_URL"];
    if (this.mongoUrl === undefined) {
      throw new Error("An URL is required for MongoDB service");
    }
    return this;
  }
}

/**
 * Least time given to a read, in milliseconds: a query whose time is spent still gets a chance to end
 */
const MIN_READ_TIME = 100;

/**
 * Run a read of a client query with the time it has left: MongoDB stops the operation past it
 * @param run - runs the read with the options to add
 * @returns the result
 * @throws ScanLimitError when MongoDB stopped it
 */
async function withinScanTime<R>(run: (options: { maxTimeMS?: number }) => Promise<R>): Promise<R> {
  const budget = scanBudget();
  if (!budget) {
    return run({});
  }
  try {
    return await run({ maxTimeMS: Math.max(MIN_READ_TIME, Math.ceil(budget.remainingTime)) });
  } catch (err: any) {
    // MaxTimeMSExpired
    if (err?.code === 50) {
      throw new ScanLimitError(`Query longer than ${budget.limits.maxTime} ms`);
    }
    throw err;
  }
}

/**
 * ASCII characters that are not letters or digits: after a backslash each is itself in a PCRE expression
 */
const ASCII_PUNCTUATION = /[^A-Za-z0-9\u0080-\u{10ffff}]/gu;

/**
 * Regular expression of a LIKE pattern for MongoDB (PCRE), to use with the `s` option
 *
 * The expression is anchored at both ends, as LIKE is in SQL and in memory. Each `%` followed by text is an atomic
 * group taking the leftmost place of that text: once placed it is never tried elsewhere, so a value that does not
 * match is refused after one pass per wildcard instead of one per combination of places.
 *
 * @param like - the LIKE pattern
 * @returns the regular expression source
 */
export function likeToMongoRegex(like: string): string {
  // Segments between the `%`
  const segments = [""];
  for (const token of WebdaQL.parseLikePattern(like)) {
    if (token.type === "any") {
      segments.push("");
    } else {
      segments[segments.length - 1] +=
        token.type === "one"
          ? "."
          : token.value.replace(ASCII_PUNCTUATION, char => (char === "\0" ? "\\x00" : `\\${char}`));
    }
  }
  if (segments.length === 1) {
    return `^${segments[0]}\\z`;
  }
  const last = segments.pop();
  const middle = segments
    .slice(1)
    .map(segment => `(?>.*?${segment})`)
    .join("");
  return `^${segments[0]}${middle}.*${last}\\z`;
}

/**
 * Get a mongodb query object from WebdaQL
 * @param expression - the WebdaQL expression
 * @returns the MongoDB filter
 */
export function mapExpression(expression: WebdaQL.Expression): any {
  if (expression instanceof WebdaQL.BooleanExpression) {
    // TRUE matches every document, FALSE none: never let FALSE fail open
    return expression.value ? {} : { $expr: false };
  } else if (expression instanceof WebdaQL.AndExpression) {
    const children = expression.children.map(e => mapExpression(e));
    if (children.some(c => c.$expr === false)) {
      return { $expr: false };
    }
    // Use $and so two conditions on the same attribute do not override each other
    const nonEmpty = children.filter(c => Object.keys(c).length > 0);
    if (nonEmpty.length === 0) {
      return {};
    }
    if (nonEmpty.length === 1) {
      return nonEmpty[0];
    }
    return { $and: nonEmpty };
  } else if (expression instanceof WebdaQL.OrExpression) {
    // An empty OR matches everything (as OrExpression.eval) and $or rejects an empty array
    if (expression.children.length === 0) {
      return {};
    }
    return {
      $or: expression.children.map(e => mapExpression(e))
    };
  } else if (expression instanceof WebdaQL.ComparisonExpression) {
    const attribute = expression.attribute.join(".");
    // MongoDB compares a list by each of its items: only CONTAINS reads the items of a list
    const scalar = (condition: any) => ({ [attribute]: { ...condition, $not: { $type: "array" } } });
    switch (expression.operator) {
      case "=":
        return scalar({ $eq: expression.value });
      case "CONTAINS":
        // Only an array holding the value (a plain `{a: v}` would also match a scalar equal to v)
        return { [attribute]: { $elemMatch: { $eq: expression.value } } };
      case "<":
        return scalar({ $lt: expression.value });
      case ">":
        return scalar({ $gt: expression.value });
      case "<=":
        return scalar({ $lte: expression.value });
      case ">=":
        return scalar({ $gte: expression.value });
      case "!=":
        // `$ne` alone also matches a missing or null field; a list differs from any value, whatever its items
        return { $or: [{ [attribute]: { $type: "array" } }, scalar({ $nin: [expression.value, null] })] };
      case "IN":
        return scalar({ $in: expression.value });
      case "LIKE":
        return scalar({ $regex: likeToMongoRegex(<string>expression.value), $options: "s" });
      case "IS NULL":
        // Matches documents where the field is null or missing
        return { [attribute]: null };
      case "IS NOT NULL":
        // Matches documents where the field exists and is not null
        return { [attribute]: { $ne: null } };
    }
  }
  return {};
}

/**
 * Anchored, case-insensitive regular expressions matching exactly the given strings: stored types resolve
 * case-insensitively (`WEBDA/USER` is `Webda/User`)
 * @param names - the strings
 * @returns one expression per distinct lower-cased string
 */
export function matchIgnoreCase(names: string[]): RegExp[] {
  return [...new Set(names.map(name => name.toLowerCase()))].map(
    name => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i")
  );
}

/**
 * Token of the page after a document
 * @param id - its `_id`, of any type: a document written by another application can have an `ObjectId`
 * @returns the token
 */
function idToken(id: unknown): string {
  return keyToken(["bson", BSON.EJSON.stringify(id, { relaxed: false })]);
}

/**
 * Filter of the documents following the one of an {@link idToken}
 *
 * `$expr` compares `_id` whatever its type, in the order of the sort, where `$gt` alone keeps the ones of the same type.
 * `$literal` makes a value of what the token holds, never an operator.
 * @param after - the values of the token
 * @returns the filter
 * @throws InvalidPageTokenError for another token
 */
function afterId(after: any[]): Document {
  try {
    if (after[0] !== "bson") throw new InvalidPageTokenError();
    return { $expr: { $gt: ["$_id", { $literal: BSON.EJSON.parse(after[1], { relaxed: false }) }] } };
  } catch {
    throw new InvalidPageTokenError();
  }
}

/**
 * The value of a field when it is an object, an empty object otherwise
 * @param field - the field, as an aggregation expression
 * @returns the expression
 */
function objectAt(field: string): Document {
  return { $cond: [{ $eq: [{ $type: field }, "object"] }, field, { $literal: {} }] };
}

/**
 * The object of a field with a value written below it: what is on the way and is not an object (missing, null, a
 * text, a list) is replaced by one
 * @param field - the field, as an aggregation expression
 * @param keys - the keys below it, the last one is written
 * @param value - the value
 * @returns the expression
 */
function written(field: string, keys: string[], value: unknown): Document {
  const [key, ...deeper] = keys;
  const below = deeper.length ? written(`${field}.${key}`, deeper, value) : { $literal: value };
  return { $mergeObjects: [objectAt(field), { [key]: below }] };
}

/**
 * The value of a field without a key below it: left as it is when there is no object to remove the key from
 * @param field - the field, as an aggregation expression
 * @param keys - the keys below it, the last one is removed
 * @returns the expression
 */
function removed(field: string, keys: string[]): Document {
  const [key, ...deeper] = keys;
  const without = deeper.length
    ? { $mergeObjects: [field, { [key]: removed(`${field}.${key}`, deeper) }] }
    : {
        $arrayToObject: {
          $filter: { input: { $objectToArray: field }, cond: { $ne: ["$$this.k", { $literal: key }] } }
        }
      };
  return { $cond: [{ $eq: [{ $type: field }, "object"] }, without, field] };
}

/**
 * The stage of an update pipeline that writes the value named by a path
 *
 * `$set` and `$unset` with a dotted field go through the lists: they would write in each item of a list found on the
 * way. The objects on the way are rebuilt here, one level at a time.
 * @param path - the attribute, then the keys below it: none starts with `$` or holds a dot
 * @param value - the value, undefined to remove what the path names
 * @returns the stage
 */
export function pathStage(path: string[], value: unknown): Document {
  const [attribute, ...keys] = path;
  const field = `$${attribute}`;
  return { $set: { [attribute]: value === undefined ? removed(field, keys) : written(field, keys, value) } };
}

/**
 * MongoDB-backed repository for a single model class
 *
 * Every object is stored as a plain document with `_id` set to its primary key
 * and `__type` set to its model identifier, so several models can share one
 * collection. The inherited MemoryRepository helpers are only used for primary
 * key and class filter computation.
 */
export class MongoRepository<T extends ModelClass> extends MemoryRepository<T> {
  /**
   * Create a new MongoRepository instance
   * @param model - the model class
   * @param pks - primary key field names
   * @param getCollection - return the collection, connecting if needed
   * @param separator - composite key separator
   */
  constructor(
    model: T,
    pks: string[],
    protected readonly getCollection: () => Promise<Collection<Document>>,
    separator?: string
  ) {
    super(model, pks, separator);
  }

  /**
   * Convert an object to the document stored in MongoDB
   * @param item - the model instance or raw data
   * @param key - the primary key
   * @param fallbackType - the type to stamp when the object declares none (null: none)
   * @returns the document
   */
  protected toDocument(
    item: any,
    key: string,
    fallbackType: string | null | undefined = (this.model as any).Metadata?.Identifier
  ): any {
    const doc = withStoredForm(() => JSON.parse(JSON.stringify(item)));
    doc._id = key;
    // An enumerable `__type` key of plain data is never trusted
    delete doc.__type;
    const type = this.declaredType(item) ?? fallbackType;
    if (type) {
      doc.__type = type;
    }
    return doc;
  }

  /**
   * Convert a stored document into a model instance
   * @param doc - the MongoDB document
   * @returns the model instance
   */
  protected fromDocument(doc: any): InstanceType<T> {
    const { _id, __type, ...data } = doc;
    const typed = typeof __type === "string" && __type !== "";
    // A document loads as the class its type resolves to (a Webda 3 form included): a subclass row as the subclass
    const clazz: any = (typed && this.findModelClass(__type)) || this.model;
    const instance = new clazz(data) as InstanceType<T>;
    if (typeof (instance as any).load === "function") {
      (instance as any).load(data);
    } else {
      Object.assign(instance as any, data);
    }
    Object.defineProperty(instance, "__type", {
      // The current identifier of a legacy type, the stored value when it is unknown or ambiguous
      value: typed ? this.currentTypeOf(instance, __type) : (this.model as any).Metadata?.Identifier,
      enumerable: false,
      configurable: true,
      writable: true
    });
    return instance;
  }

  /**
   * Aggregation expression of the `__type` a written document keeps: its stored type, rewritten to the current
   * identifier when it is a legacy form of this model family (see `legacyTypeRewrites`), or the type of the object
   * written. A type which tells no model is kept.
   * @param declared - the type of the object written, undefined for plain data
   * @returns the expression, `"$__type"` when nothing is rewritten
   */
  protected keptTypeExpression(declared?: string): any {
    if (declared) {
      const stored = { $toLower: { $ifNull: ["$__type", ""] } };
      return { $cond: [{ $in: [stored, this.undeterminedTypes()] }, "$__type", { $literal: declared }] };
    }
    const rewrites = Object.entries(this.legacyTypeRewrites());
    if (!rewrites.length) {
      return "$__type";
    }
    return {
      $switch: {
        branches: rewrites.map(([stored, current]) => ({
          case: { $eq: [{ $toLower: { $ifNull: ["$__type", ""] } }, stored] },
          then: current
        })),
        default: "$__type"
      }
    };
  }

  /**
   * Return the filter of the document of a key when it belongs to this model (neither the one of another model sharing
   * the collection, nor the one of another key stored under the same former string form), with its write condition
   * @param located - the key given by `writeAt()`
   * @param conditionField - field to check, or a list of them
   * @param condition - expected value, or the list of them for a list of fields
   * @returns the filter
   */
  protected getFilter(located: any, conditionField?: any, condition?: any): any {
    const classFilter = this.getClassFilter(true);
    const filter: any = { _id: this.getPrimaryKey(located).toString() };
    const conditions = Object.entries(this.storedKeyFields(located)).map(([field, value]) => ({
      [field]: { $eq: value }
    }));
    if (classFilter) {
      conditions.unshift(classFilter);
    }
    if (conditions.length) {
      filter.$and = conditions;
    }
    const several = Array.isArray(conditionField);
    (several ? conditionField : conditionField ? [conditionField] : []).map(String).forEach((field, index) => {
      if (/^(_id|\$)/.test(field)) {
        throw new Error("Invalid condition field");
      }
      const value = several ? condition[index] : condition;
      filter[field] = { $eq: value instanceof Date ? value.toISOString() : (value ?? null) };
    });
    return filter;
  }

  /**
   * Return the filter of a collection write: the document of the key, with the condition on the item (see
   * `matchesItemCondition`)
   * @param located - the key given by `writeAt()`
   * @param prop - the validated collection
   * @param index - the validated index of the item, undefined to append
   * @param field - the field of the item to check, undefined to compare the item itself
   * @param expected - the expected value, `undefined` or `null` for an absent field
   * @returns the filter
   * @throws UpdateConditionFailError for the condition of an append: there is no item to check
   */
  protected getItemFilter(located: any, prop: string, index: number | undefined, field: any, expected: any): any {
    const filter = this.getFilter(located);
    if (!this.hasItemCondition(field, expected)) {
      return filter;
    }
    if (index === undefined) {
      throw new UpdateConditionFailError(filter._id, String(field), expected);
    }
    // An expression reads this very item: the path `items.0.name` also matches a field named "0" of every item
    const items = { $cond: [{ $isArray: `$${prop}` }, `$${prop}`, []] };
    const value = {
      $let: {
        vars: { item: { $arrayElemAt: [items, Number(index)] } },
        in: field === undefined || field === null ? "$$item" : `$$item.${String(field)}`
      }
    };
    filter[`${prop}.${index}`] = { $exists: true };
    filter.$expr = {
      $eq: [
        { $ifNull: [value, null] },
        { $literal: expected instanceof Date ? expected.toISOString() : (expected ?? null) }
      ]
    };
    return filter;
  }

  /** @override */
  async get(primaryKey: any): Promise<any> {
    return this.readAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const doc = await (await this.getCollection()).findOne(this.getFilter(located));
      if (doc === null) {
        throw new ModelNotFoundError(key);
      }
      return this.fromDocument(doc);
    });
  }

  /** @override */
  async getMany(primaryKeys: any[]): Promise<any[]> {
    const classFilter = this.getClassFilter(true);
    return this.getByGroups(
      primaryKeys,
      async keys => {
        const filter = { _id: { $in: <any[]>keys }, ...(classFilter ? { $and: [classFilter] } : {}) };
        const docs = await (await this.getCollection()).find(filter).toArray();
        return new Map(docs.map(doc => [String(doc._id), doc]));
      },
      doc => this.fromDocument(doc),
      // structuredClone loses the BSON types
      { copy: doc => BSON.deserialize(BSON.serialize(doc)) as typeof doc }
    );
  }

  /** @override */
  async create(data: any, save: boolean = true): Promise<any> {
    // Build the item once so a primary key generated by the model (e.g. UuidModel)
    // is the one stored, even when the input carries an undefined key
    const item = this.buildItem(data);
    await this.createAt(item, async located => {
      const key = this.getPrimaryKey(located).toString();
      if (save !== false) {
        try {
          await (await this.getCollection()).insertOne(this.toDocument(item, key));
        } catch (err) {
          if (typeof err === "object" && err !== null && "code" in err && err.code === 11000) {
            throw new AlreadyExistsError(key);
          }
          throw err;
        }
      }
    });
    return item;
  }

  /** @override */
  async update(data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(data, async located => {
      const key = this.getPrimaryKey(located).toString();
      const collection = await this.getCollection();
      const { __type, ...document } = this.toDocument(data, key, null);
      // In one atomic write, the type depends on the stored one. Plain data (ModelRef.update) keeps it: a write through a
      // parent repository never re-types a subclass document, a legacy type is rewritten to its current identifier.
      // `$literal` keeps `$`-prefixed values as data.
      const res = await collection.updateOne(this.getFilter(located, conditionField, condition), [
        { $replaceWith: { $mergeObjects: [{ $literal: document }, { __type: this.keptTypeExpression(__type) }] } }
      ]);
      if (res.matchedCount === 0) {
        throw conditionField
          ? new UpdateConditionFailError(key as any, conditionField as string, condition)
          : new StoreNotFoundError(key as any, this.getCollectionName());
      }
    });
  }

  /** @override */
  async patch(primaryKey: any, data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      // A field path cannot hold a key starting with `$`: such a path is written with its whole attribute, as read
      const named = Object.keys(data ?? {}).some(
        name => name.includes(".") && name.split(".").some(k => k.startsWith("$"))
      )
        ? foldPaths(data, await this.get(located))
        : (data ?? {});
      const { attributes, removed, paths } = readPatch(named);
      const $set = withStoredForm(() => JSON.parse(JSON.stringify(attributes)));
      delete $set._id;
      delete $set.__type;
      const gone = removed.filter(name => name !== "_id" && name !== "__type");
      // One atomic pipeline: the fields are merged at the top level and a legacy type gets its current identifier.
      // `$literal` keeps `$`-prefixed values as data, and replaces the object a path names instead of merging it.
      const stages: any[] = [{ $replaceWith: { $mergeObjects: ["$$ROOT", { $literal: $set }] } }];
      if (gone.length) stages.push({ $unset: gone });
      for (const { path, value } of paths) {
        stages.push(
          pathStage(path, value === undefined ? undefined : withStoredForm(() => JSON.parse(JSON.stringify(value))))
        );
      }
      stages.push({ $set: { __type: this.keptTypeExpression() } });
      const res = await (
        await this.getCollection()
      ).updateOne(this.getFilter(located, conditionField, condition), stages);
      if (res.matchedCount === 0) {
        throw conditionField
          ? new UpdateConditionFailError(key as any, conditionField as string, condition)
          : new StoreNotFoundError(key as any, this.getCollectionName());
      }
    });
  }

  /** @override */
  async delete(primaryKey: any, conditionField?: any, condition?: any): Promise<void> {
    const deleted = this.writeAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const res = await (await this.getCollection()).deleteOne(this.getFilter(located, conditionField, condition));
      if (res.deletedCount === 0) {
        throw conditionField
          ? new UpdateConditionFailError(key as any, conditionField as string, condition)
          : new StoreNotFoundError(key as any, this.getCollectionName());
      }
    });
    await deleted.catch(err => {
      // Deleting a missing record is not an error
      if (conditionField || !(err instanceof StoreNotFoundError)) throw err;
    });
  }

  /** @override */
  async storedTypeAt(primaryKey: any): Promise<string | null | undefined> {
    const _id: any = this.getPrimaryKey(primaryKey).toString();
    const doc = await (await this.getCollection()).findOne({ _id }, { projection: { __type: 1 } });
    if (doc === null) {
      return undefined;
    }
    return typeof doc.__type === "string" ? doc.__type : null;
  }

  /** @override */
  async discardRow(primaryKey: any, type: string | null): Promise<void> {
    const _id: any = this.getPrimaryKey(primaryKey).toString();
    await (await this.getCollection()).deleteOne({ _id, __type: type });
  }

  /** @override */
  async exists(primaryKey: any): Promise<boolean> {
    return this.existsAt(primaryKey, async located => {
      return (await (await this.getCollection()).countDocuments(this.getFilter(located), { limit: 1 })) === 1;
    });
  }

  /**
   * Add the `@updatedAt` attribute of the model to a partial update, when the model tags one: the update is a
   * write of the object
   * @param update - the update document, changed in place
   * @returns the update document
   */
  protected withUpdateDate(update: Record<string, any>): Record<string, any> {
    const attribute = this.updatedAtAttribute();
    if (attribute) {
      update.$set = { ...update.$set, [attribute]: new Date().toISOString() };
    }
    return update;
  }

  /** @override */
  async removeAttribute(primaryKey: any, attribute: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const res = await (
        await this.getCollection()
      ).updateOne(
        this.getFilter(located, conditionField, condition),
        this.withUpdateDate({ $unset: { [String(attribute)]: 1 } })
      );
      if (res.matchedCount === 0) {
        if (conditionField) {
          throw new UpdateConditionFailError(key as any, conditionField as string, condition);
        }
        throw new StoreNotFoundError(key as any, this.getCollectionName());
      }
    });
  }

  /** @override */
  async compareAndSet(
    primaryKey: any,
    path: (string | number)[],
    expected: string,
    value: string
  ): Promise<boolean | undefined> {
    const segments = path.map(String);
    if (segments.some(segment => segment === "" || segment.includes(".") || segment.startsWith("$"))) {
      // Not a field name of a dotted path
      return undefined;
    }
    return this.setAt(primaryKey, async located => {
      const field = segments.join(".");
      const res = await (
        await this.getCollection()
      ).updateOne(this.getFilter(located, field, expected), {
        $set: { [field]: value }
      });
      return res.matchedCount === 1;
    });
  }

  /** @override */
  async incrementAttributes(primaryKey: any, info: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const $inc: Record<string, number> = {};
      if (Array.isArray(info)) {
        for (const e of info) {
          if (typeof e === "string") {
            $inc[e] = 1;
          } else {
            $inc[e.property] = e.value ?? 1;
          }
        }
      } else {
        for (const [property, value] of Object.entries(info)) {
          $inc[property] = value as number;
        }
      }
      const numbers = Object.entries($inc).filter(([, value]) => typeof value !== "number");
      if (numbers.length) {
        throw new NotANumberError(numbers.map(([property]) => property).join(", "));
      }
      const filter = this.getFilter(located, conditionField, condition);
      const collection = await this.getCollection();
      const res = await collection.updateOne(filter, this.withUpdateDate({ $inc })).catch(async err => {
        // TypeMismatch: an attribute holds something else than a number
        if (err?.code !== 14 || Object.keys($inc).some(property => property.split(".").some(k => k.startsWith("$")))) {
          throw err;
        }
        // A null counts from zero, as a missing attribute: any other value refuses the increment
        const numeric = ["missing", "null", "int", "long", "double", "decimal"];
        const added = Object.entries($inc).map(([property, value]) => [
          property,
          { $add: [{ $ifNull: [`$${property}`, 0] }, value] }
        ]);
        const counted = await collection.updateOne(
          {
            $and: [
              filter,
              { $expr: { $and: Object.keys($inc).map(property => ({ $in: [{ $type: `$${property}` }, numeric] })) } }
            ]
          },
          [{ $set: { ...Object.fromEntries(added), ...this.withUpdateDate({}).$set } }]
        );
        if (counted.matchedCount === 0 && (await collection.countDocuments(filter, { limit: 1 }))) {
          throw new NotANumberError(Object.keys($inc).join(", "));
        }
        return counted;
      });
      if (res.matchedCount === 0) {
        if (conditionField) {
          throw new UpdateConditionFailError(key as any, conditionField as string, condition);
        }
        throw new StoreNotFoundError(key as any, this.getCollectionName());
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
      const key = this.getPrimaryKey(located).toString();
      const prop = String(collection);
      if (!/^[A-Za-z0-9_]+$/.test(prop)) {
        throw new Error("Invalid collection property name");
      }
      const value = withStoredForm(() => JSON.parse(JSON.stringify(item)));
      let params: any;
      if (index === undefined) {
        params = this.withUpdateDate({ $push: { [prop]: value } });
      } else {
        if (!/^\d+$/.test(String(index))) {
          throw new Error("Invalid collection index");
        }
        params = this.withUpdateDate({ $set: { [`${prop}.${index}`]: value } });
      }
      const filter = this.getItemFilter(located, prop, index, itemWriteConditionField, itemWriteCondition);
      const res = await (await this.getCollection()).updateOne(filter, params);
      if (res.matchedCount === 0) {
        if (this.hasItemCondition(itemWriteConditionField, itemWriteCondition)) {
          throw new UpdateConditionFailError(key as any, String(itemWriteConditionField), itemWriteCondition);
        }
        throw new StoreNotFoundError(key as any, this.getCollectionName());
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
    await this.writeAt(primaryKey, async located => {
      const key = this.getPrimaryKey(located).toString();
      const prop = String(collection);
      if (!/^[A-Za-z0-9_]+:\d+$/.test(`${prop}:${index}`)) {
        throw new Error("Invalid collection parameters");
      }
      const filter = this.getItemFilter(located, prop, index, itemWriteConditionField, itemWriteCondition);
      // MongoDB has no operator taking an array element out by index: the array is rebuilt without it in one atomic
      // pipeline. Two updates would let a concurrent write move the items in between.
      const items = { $cond: [{ $isArray: `$${prop}` }, `$${prop}`, []] };
      const $set: Record<string, any> = {
        [prop]: {
          $map: {
            input: { $filter: { input: { $range: [0, { $size: items }] }, cond: { $ne: ["$$this", Number(index)] } } },
            in: { $arrayElemAt: [items, "$$this"] }
          }
        }
      };
      const res = await (await this.getCollection()).updateOne(filter, [this.withUpdateDate({ $set })]);
      if (res.matchedCount === 0) {
        if (this.hasItemCondition(itemWriteConditionField, itemWriteCondition)) {
          throw new UpdateConditionFailError(key as any, String(itemWriteConditionField), itemWriteCondition);
        }
        throw new StoreNotFoundError(key as any, this.getCollectionName());
      }
    });
  }

  /**
   * Build the MongoDB filter restricting results to this model and its subclasses, whatever form their `__type` has
   * (Webda 3 short, lower-case and aliased types included, matched case-insensitively)
   *
   * Documents without `__type` (written before stamping) and documents typed as a strict ancestor of the table root
   * belong to the table root and its ancestors; to every model when the table root is not known
   * @param byKey - whether the document is selected by its key: one whose type tells no model is then reached by any
   *   model
   * @returns the class filter or undefined if the model has no metadata
   */
  protected getClassFilter(byKey: boolean = false): any {
    const ids = this.buildClassFilterIdentifiers();
    if (!ids) {
      return undefined;
    }
    // A model unknown to the application keeps the exact matching of its own hierarchy
    const typed = (names: string[]) => ({
      __type: { $in: this.typeResolver().exactOnly ? names : matchIgnoreCase(names) }
    });
    const conditions: any[] = [typed([...new Set([...ids, ...this.acceptedTypes()])])];
    if (byKey || this.belongsToModel(undefined)) {
      conditions.push({ __type: null }, { __type: "" });
      const ancestors = [...this.tableRootAncestorTypes(), ...(byKey ? this.undeterminedTypes().filter(Boolean) : [])];
      if (ancestors.length) {
        conditions.push(typed(ancestors));
      }
    }
    return { $or: conditions };
  }

  /**
   * Translate a WebdaQL filter to a MongoDB filter restricted to this model
   * @param expression - the WebdaQL expression
   * @returns the MongoDB filter
   */
  protected buildFilter(expression: WebdaQL.Expression): any {
    const filter = mapExpression(expression);
    const classFilter = this.getClassFilter();
    if (classFilter) {
      return Object.keys(filter).length ? { $and: [classFilter, filter] } : classFilter;
    }
    return filter;
  }

  /**
   * Translate an aggregation to a MongoDB pipeline
   *
   * Group keys live in `_id.gN` and are flattened by executeAggregation, since MongoDB
   * cannot project dotted output names. The query is validated again first: paths and aliases become
   * field references and output names.
   * @param query - the aggregation
   * @returns the pipeline
   */
  buildAggregationPipeline(query: WebdaQL.AggregationQuery): any[] {
    WebdaQL.validateAggregation(query);
    const id: Record<string, any> = {};
    const sortKeys: Record<string, string> = {};
    query.groupBy.forEach((path, i) => {
      // $ifNull: a missing field and an explicit null always share one group
      id[`g${i}`] = { $ifNull: [`$${path}`, null] };
      sortKeys[path] = `_id.g${i}`;
    });
    const group: Record<string, any> = { _id: query.groupBy.length ? id : null };
    const sizes: Record<string, any> = {};
    for (const [alias, metric] of Object.entries(query.metrics)) {
      const field = `$${metric.field}`;
      sortKeys[alias] = alias;
      switch (metric.fn) {
        case "COUNT":
          group[alias] = metric.field
            ? { $sum: { $cond: [{ $ne: [{ $ifNull: [field, null] }, null] }, 1, 0] } }
            : { $sum: 1 };
          break;
        case "COUNT_DISTINCT":
          group[alias] = { $addToSet: field };
          sizes[alias] = { $size: { $filter: { input: `$${alias}`, cond: { $ne: ["$$this", null] } } } };
          break;
        case "SUM":
          group[alias] = { $sum: field };
          break;
        case "AVG":
          group[alias] = { $avg: field };
          break;
        case "MIN":
          group[alias] = { $min: field };
          break;
        case "MAX":
          group[alias] = { $max: field };
          break;
      }
    }
    const pipeline: any[] = [{ $match: this.buildFilter(query.filter) }, { $group: group }];
    if (Object.keys(sizes).length) {
      pipeline.push({ $addFields: sizes });
    }
    const sort: Record<string, 1 | -1> = {};
    for (const order of query.orderBy ?? []) {
      sort[sortKeys[order.key]] = order.direction === "ASC" ? 1 : -1;
    }
    if (!Object.keys(sort).length && query.groupBy.length) {
      query.groupBy.forEach((_, i) => (sort[`_id.g${i}`] = 1));
    }
    if (Object.keys(sort).length) {
      pipeline.push({ $sort: sort });
    }
    const limit = query.limit ?? (query.groupBy.length ? this.aggregationOptions.maxGroups + 1 : undefined);
    if (limit) {
      pipeline.push({ $limit: limit });
    }
    return pipeline;
  }

  /** @override — MongoDB aggregation pipeline */
  protected async executeAggregation(query: WebdaQL.AggregationQuery): Promise<WebdaQL.AggregationResult<any>> {
    const docs = await (
      await this.getCollection()
    )
      .aggregate(this.buildAggregationPipeline(query), { allowDiskUse: true })
      .toArray();
    if (query.limit === undefined && docs.length > this.aggregationOptions.maxGroups) {
      throw new WebdaQL.AggregationError(
        "AGGREGATION_TOO_MANY_GROUPS",
        `Aggregation exceeds ${this.aggregationOptions.maxGroups} groups`
      );
    }
    const rows = docs.map(doc => {
      const row: Record<string, unknown> = {};
      query.groupBy.forEach((path, i) => (row[path] = doc._id?.[`g${i}`] ?? null));
      for (const [alias, metric] of Object.entries(query.metrics)) {
        row[alias] = doc[alias] ?? (metric.fn === "SUM" || metric.fn.startsWith("COUNT") ? 0 : null);
      }
      return row;
    });
    if (!rows.length && !query.groupBy.length) {
      // MongoDB returns no document for an empty global aggregation, SQL and the spec return one row
      return { rows: new WebdaQL.Aggregator(query).rows(), native: true };
    }
    return { rows, native: true };
  }

  /** @override — `countDocuments`, with a limit of max + 1 for a capped count */
  protected async executeCount(filter: WebdaQL.Expression, max?: number): Promise<CountResult> {
    const collection = await this.getCollection();
    const n = await withinScanTime(timeout =>
      collection.countDocuments(this.buildFilter(filter), { ...(max !== undefined && { limit: max + 1 }), ...timeout })
    );
    return max !== undefined && n > max
      ? { value: max, relation: "gte", native: true }
      : { value: n, relation: "eq", native: true };
  }

  /** @override — translate the WebdaQL query to a MongoDB find */
  async query(query: string | any): Promise<{ results: InstanceType<T>[]; continuationToken?: string }> {
    // A query object built or changed by code goes back through the grammar: no forged operator reaches MongoDB
    const parsed: any = typeof query === "string" ? WebdaQL.parse(query) : WebdaQL.normalizeQuery(query);
    // DELETE / UPDATE go to deleteMany / updateMany; a field list is not a projection here
    WebdaQL.assertFilterQuery(parsed);
    const { offset, after } = readPageToken(parsed.continuationToken, parsed.orderBy?.length ? 0 : 2);
    const sort: Record<string, 1 | -1> = {};
    for (const order of parsed.orderBy ?? []) {
      sort[order.field] = order.direction === "ASC" ? 1 : -1;
    }
    // The key last: a page counts the documents before it, their order must be the same each time
    sort._id ??= 1;
    if (parsed.limit === 0) {
      return { results: [] };
    }
    const limit = parsed.limit ?? 1000;
    const matching = this.buildFilter(parsed.filter);
    // A seek in the index of the keys, where MongoDB would read every document before a `skip`
    const filter = after ? { $and: [matching, afterId(after)] } : matching;
    const collection = await this.getCollection();
    const docs = await withinScanTime(timeout =>
      collection.find(filter, timeout).sort(sort).skip(offset).limit(limit).toArray()
    );
    const results = docs.map(doc => this.fromDocument(doc));
    return {
      results,
      continuationToken:
        results.length < limit
          ? undefined
          : parsed.orderBy?.length
            ? (offset + limit).toString()
            : idToken(docs[docs.length - 1]._id)
    };
  }

  /**
   * MongoDB filter of the objects a statement targets: its WHERE and the class filter, restricted to the first
   * LIMIT documents when the statement has a LIMIT (MongoDB bulk writes have none)
   * @param statement - the parsed statement
   * @returns the filter, undefined when LIMIT is 0
   */
  protected async getStatementFilter(statement: WebdaQL.Query): Promise<any | undefined> {
    const filter = this.buildFilter(statement.filter);
    if (statement.limit === undefined) {
      return filter;
    }
    if (statement.limit <= 0) {
      return undefined;
    }
    // Collect the keys first: the update cannot meet an object twice, and LIMIT is honoured
    const ids = (
      await (
        await this.getCollection()
      )
        .find(filter, { projection: { _id: 1 } })
        .limit(statement.limit)
        .toArray()
    ).map(doc => doc._id);
    // The WHERE is kept: a document that stopped matching since the find is left alone
    return { $and: [filter, { _id: { $in: ids } }] };
  }

  /**
   * Delete in bulk with one `deleteMany`: no per-object event (see `Repository.deleteMany`)
   * @override
   */
  async deleteMany(statement: string | WebdaQL.Query, params?: WebdaQL.QueryParameters): Promise<number> {
    const parsed = await this.parseStatement("DELETE", statement, params);
    const filter = await this.getStatementFilter(parsed);
    if (!filter) return 0;
    return (await (await this.getCollection()).deleteMany(filter)).deletedCount;
  }

  /**
   * Update in bulk with one `updateMany` and `$set` (dotted targets create their parents): no per-object event
   * (see `Repository.updateMany`)
   * @override
   */
  async updateMany(statement: string | WebdaQL.Query, params?: WebdaQL.QueryParameters): Promise<number> {
    const parsed = await this.parseStatement("UPDATE", statement, params);
    const filter = await this.getStatementFilter(parsed);
    if (!filter) return 0;
    const $set: Record<string, any> = {};
    for (const { field, value } of parsed.assignments!) {
      $set[field] = value;
    }
    return (await (await this.getCollection()).updateMany(filter, { $set })).matchedCount;
  }

  /**
   * Name of the underlying collection, used in errors
   * @returns the collection name
   */
  protected getCollectionName(): string {
    return (this.model as any).Metadata?.Identifier ?? "MongoDB";
  }
}

/**
 * Store Objects in MongoDB
 *
 * Parameters:
 *   mongoUrl: 'mongodb://127.0.0.1:27017' // If not found try to read WEBDA_MONGO_URL env variable
 *
 * @WebdaModda
 */
export class MongoStore<K extends MongoParameters = MongoParameters> extends Store<K> implements MigratableStore {
  /**
   * Connect promise
   */
  protected _connectPromise?: Promise<Collection<Document>>;
  /**
   * Client
   */
  _client?: MongoClient;
  /**
   * Database client
   */
  _db?: Db;
  /**
   * Collection
   */
  _collection?: Collection<Document>;

  /**
   * Connect to MongoDB if not already connected
   * @param params - the parameters of the connection
   * @returns the collection
   */
  async _connect(params?: MongoParameters): Promise<Collection<Document>> {
    // Read even when the connection is there: the callback that follows them may come after a first statement. A
    // statement that comes before it uses the parameters of the moment, which the callback follows
    const { mongoUrl, options, database, databaseOptions, collection } =
      params ??
      ServiceParameters.untracked(() => {
        const { mongoUrl, options, database, databaseOptions, collection } = this.parameters;
        return { mongoUrl, options, database, databaseOptions, collection };
      });
    this._connectPromise ??= (async () => {
      const client = new MongoClient(SecretString.unwrap(mongoUrl) as string, SecretString.unwrap(options));
      // Kept before it connects, and again after: stop() may have run meanwhile, and runs again after a late init()
      this._client = client;
      await client.connect();
      this._client = client;
      this._db = client.db(database, databaseOptions);
      this._collection = this._db.collection(collection);
      return this._collection;
    })();
    return this._connectPromise;
  }

  /**
   * Close the connection: the next statement opens one with the current parameters
   */
  protected async disconnect(): Promise<void> {
    const client = this._client;
    this._connectPromise = undefined;
    this._client = undefined;
    this._db = undefined;
    this._collection = undefined;
    await client?.close();
  }

  /**
   * @override
   */
  async init(): Promise<this> {
    await this.parameters.with(async params => {
      try {
        await this._connect(params);
      } catch (err) {
        await this.disconnect();
        throw err;
      }
      return () => this.disconnect();
    });
    return super.init();
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    await this.disconnect();
    await super.stop();
  }

  /**
   * Build and return a MongoRepository for the given model
   *
   * The collection is resolved lazily so the repository can be registered
   * before the store is connected.
   * @param model - the model class
   * @returns a repository backed by the store collection
   */
  @InstanceCache()
  getRepository<T extends ModelClass>(model: T): Repository<T> {
    const meta = useModelMetadata(model);
    const pks = meta.PrimaryKey;
    const inner = new MongoRepository<T>(model, pks, () => this._connect(), meta.PrimaryKeySeparator);
    // Wrap in EventRepository so typed CRUD events fire; consumers reach them
    // via useRepository(model).on(...).
    // Untyped documents of the shared collection belong to the first model of the store
    return new EventRepository<T>(model, pks, inner, meta.PrimaryKeySeparator).setTableRoot(
      this.getTableRoot()
    ) as unknown as Repository<T>;
  }

  /**
   * One table: the collection of the store
   * @override
   */
  getRawTables(): RawTable[] {
    // Listed for each scan: it is never the collection of the start
    const name = ServiceParameters.untracked(() => this.parameters.collection);
    return [{ name, root: this.getTableRoot(), models: this.getServedModels() }];
  }

  /**
   * Refuse a table that is not the collection of this store
   * @param table - the requested table
   */
  protected checkCollection(table: string): void {
    if (table !== this.parameters.collection) {
      throw new Error(`Unknown table ${table} in store ${this.getName()}`);
    }
  }

  /**
   * Documents ordered by `_id`, the token is the last `_id` of the page
   * @override
   */
  async rawPages(table: string, batchSize: number, token?: string): Promise<RawPage> {
    this.checkCollection(table);
    const docs = await (
      await this._connect()
    )
      .find(token === undefined ? {} : { _id: { $gt: <any>token } })
      .sort({ _id: 1 })
      .limit(batchSize + 1)
      .toArray();
    const rows = docs.slice(0, batchSize).map(({ _id, ...data }) => ({ table, key: String(_id), data }));
    return {
      rows,
      continuationToken: docs.length > batchSize ? rows[rows.length - 1].key : undefined
    };
  }

  /**
   * Set top-level fields of the document in one update, no read: `$literal` keeps `$`-prefixed values as data
   * @override
   */
  async rawPatch(table: string, key: string, patch: RawPatch): Promise<void> {
    this.checkCollection(table);
    const res = await (
      await this._connect()
    ).updateOne({ _id: <any>key }, [{ $replaceWith: { $mergeObjects: ["$$ROOT", { $literal: patch }] } }]);
    if (res.matchedCount === 0) {
      throw new RawRowNotFound(key);
    }
  }

  /**
   * Exact counts with one `$group` on the collection: never truncated
   * @override
   */
  async countStoredTypes(_maxRows: number): Promise<StoredTypeCounts> {
    const counts: Record<string, number> = {};
    const groups = await (
      await this._connect()
    )
      .aggregate([
        {
          $group: {
            // A missing, empty or non-string type is untyped, as for the other stores
            _id: {
              $cond: [
                { $and: [{ $eq: [{ $type: "$__type" }, "string"] }, { $ne: ["$__type", ""] }] },
                "$__type",
                UNTYPED
              ]
            },
            n: { $sum: 1 }
          }
        }
      ])
      .toArray();
    for (const group of groups) {
      counts[group._id] = (counts[group._id] ?? 0) + group.n;
    }
    return { tables: { [this.parameters.collection]: counts }, truncated: false };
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
   * Remove every document from the collection (used in tests)
   */
  async __clean(): Promise<void> {
    await (await this._connect()).deleteMany({});
  }
}

export default MongoStore;
