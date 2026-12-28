import {
  DocumentReference,
  FieldPath,
  FieldValue,
  Firestore,
  OrderByDirection,
  Timestamp,
  Transaction
} from "@google-cloud/firestore";
import {
  EventRepository,
  InstanceCache,
  MemoryRepository,
  scanBudget,
  Store,
  InvalidKeyError,
  ModelNotFoundError,
  StoreNotFoundError,
  StoreParameters,
  WebdaError,
  UpdateConditionFailError,
  useModel,
  useModelMetadata
} from "@webda/core";
import type { ModelClass, Repository } from "@webda/core";
import * as WebdaQL from "@webda/ql";

/**
 * Least documents read by a request when a part of the query is applied on them here
 */
const FILTERED_PAGE = 100;

/**
 * Definition of a FireStore index
 */
export type FireStoreIndex = { [key: string]: "asc" | "desc" };
/**
 * Stored version of indexes
 */
export type FireStoreIndexOrder = { [key: string]: Set<"asc" | "desc"> };

/**
 * Result of a Firestore find, `filter` is the part of the query that Firestore
 * could not apply natively and that was applied in memory (`true` if none)
 */
export interface FireStoreFindResult<T> {
  /**
   * Results
   */
  results: T[];
  /**
   * Filter
   */
  filter: WebdaQL.Expression | true;
  /**
   * Continuation token
   */
  continuationToken?: string;
}

/**
 * Firestore error code for a missing document
 */
const NOT_FOUND = 5;
/**
 * Firestore error code for an already existing document
 */
const ALREADY_EXISTS = 6;

/**
 * Firebase parameters
 */
export class FireStoreParameters extends StoreParameters {
  /**
   * Collection to use
   */
  collection!: string;
  /**
   * Per-model collection overrides.
   * Maps a model identifier (e.g. "Webda/User") to a collection name.
   * When not specified, the first model uses `collection` and others use their identifier
   * lowercased with "/" replaced by "_".
   */
  /**
   * Collections
   * @default {}
   */
  collections!: { [modelIdentifier: string]: string };
  /**
   * To allow efficient query on several fields
   *
   * @see https://firebase.google.com/docs/firestore/query-data/queries
   */
  /**
   * Compound indexes
   * @default []
   */
  compoundIndexes!: FireStoreIndex[];

  /**
   * @override
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.compoundIndexes ??= [];
    this.collections ??= {};
    return this;
  }
}

/**
 * Recursively convert a value to what Firestore can store
 *
 * Dates are kept as is (Firestore stores them as Timestamp), objects exposing a
 * `toJSON` (models, binaries) are serialized first, functions and undefined are dropped
 *
 * @param value - the value to convert
 * @returns the Firestore compatible value
 */
export function toFirestore(value: any): any {
  if (value === undefined || value === null || value instanceof Date) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(v => toFirestore(v));
  }
  if (typeof value === "object") {
    if (typeof value.toJSON === "function") {
      const json = value.toJSON();
      if (json !== value) {
        return toFirestore(json);
      }
    }
    const res: Record<string, any> = {};
    for (const key of Object.keys(value)) {
      if (value[key] === undefined || typeof value[key] === "function") {
        continue;
      }
      res[key] = toFirestore(value[key]);
    }
    return res;
  }
  return value;
}

/**
 * Recursively replace Timestamp by Date
 * @param doc - the Firestore document data
 * @returns the data with Date objects
 */
export function giveDatesBack(doc: any): any {
  if (doc instanceof Timestamp) {
    return doc.toDate();
  } else if (Array.isArray(doc)) {
    return doc.map(d => giveDatesBack(d));
  } else if (doc instanceof Object) {
    const res: Record<string, any> = {};
    Object.keys(doc).forEach(k => {
      res[k] = giveDatesBack(doc[k]);
    });
    return res;
  }
  return doc;
}

/**
 * Firestore-backed repository for a single model class
 *
 * Every object is stored as a document of the collection, keyed by its primary key.
 * The inherited MemoryRepository is only used for its helpers, every storage
 * method hits Firestore.
 */
export class FireStoreRepository<T extends ModelClass> extends MemoryRepository<T> {
  /**
   * Compound indexes available, keyed by the sorted fields joined with "/"
   */
  protected compoundIndexes: { [key: string]: FireStoreIndexOrder } = {};

  /**
   * Create a new FireStoreRepository instance
   * @param model - the model class
   * @param pks - primary key field names
   * @param firestore - the Firestore client
   * @param collection - the collection name
   * @param indexes - compound indexes declared on the store
   * @param log - logger of the store
   * @param separator - primary key separator
   */
  constructor(
    model: T,
    pks: string[],
    protected readonly firestore: Firestore,
    protected readonly collection: string,
    indexes: FireStoreIndex[] = [],
    protected readonly log: (level: any, ...args: any[]) => void = () => {},
    separator?: string
  ) {
    // Pass an empty Map — we do NOT use in-memory storage
    super(model, pks, separator, new Map<string, string>() as any);
    indexes.forEach(a => {
      const key = Object.keys(a).sort().join("/");
      // Should contain the array of accessible order
      this.compoundIndexes[key] = {};
      Object.keys(a).forEach(field => {
        this.compoundIndexes[key][field] ??= new Set<"asc" | "desc">();
        this.compoundIndexes[key][field].add(a[field]);
      });
    });
  }

  /**
   * The backing collection name for this repository's model
   * @returns the collection name
   */
  getCollection(): string {
    return this.collection;
  }

  /**
   * Get Document Reference
   * @param primaryKey - the object or primary key
   * @returns the document reference
   */
  getDocumentRef(primaryKey: any): DocumentReference {
    const key = this.getPrimaryKey(primaryKey).toString();
    // A document id is one segment of a path: `/` starts another, `.` and `..` are not ids, `__name__` is reserved
    if (key.includes("/") || key === "." || key === ".." || /^__.*__$/.test(key)) {
      throw new InvalidKeyError("not a document id");
    }
    return this.firestore.doc(`${this.collection}/${key}`);
  }

  /**
   * Deserialize a Firestore document into a model instance
   * @param data - the document data
   * @returns the model instance
   */
  protected fromFirestore(data: any): InstanceType<T> {
    data = giveDatesBack(data);
    const instance = new this.model({}) as InstanceType<T>;
    if (typeof (instance as any).load === "function") {
      (instance as any).load(data);
    } else {
      Object.assign(instance as any, data);
    }
    return instance;
  }

  /**
   * Verify a write condition
   * @param uid - the object key, for the error
   * @param data - the current data
   * @param field - the field to check
   * @param condition - the expected value
   */
  protected checkFirestoreCondition(uid: string, data: any, field: string | undefined, condition: any): void {
    if (!field) {
      return;
    }
    const current = data?.[field] instanceof Timestamp ? data[field].toDate().toISOString() : data?.[field];
    if (condition instanceof Date) {
      condition = condition.toISOString();
    }
    if (current !== condition) {
      throw new UpdateConditionFailError(uid as any, field, condition);
    }
  }

  /**
   * Translate Firestore not found error
   * @param uid - the object key
   * @param err - the error raised
   */
  protected translateError(uid: string, err: any): never {
    if (err?.code === NOT_FOUND) {
      throw new StoreNotFoundError(uid as any, this.collection);
    }
    throw err;
  }

  /**
   * Read, in the transaction that writes it, the document of a key: never the one of another key stored under the
   * same former string form
   * @param transaction - the transaction
   * @param docRef - the document reference
   * @param located - the key given by `writeAt()`
   * @returns the document data
   * @throws StoreNotFoundError when the document does not exist for this key
   */
  protected async readLocated(transaction: Transaction, docRef: DocumentReference, located: any): Promise<any> {
    const data = (await transaction.get(docRef)).data();
    if (!data || !this.holdsLocated(located, () => this.fromFirestore(data))) {
      throw new StoreNotFoundError(docRef.id as any, this.collection);
    }
    return data;
  }

  /**
   * Update fields of a document without reading them: in a transaction only when its key has to be checked
   * @param primaryKey - the object or primary key
   * @param values - the fields to update
   */
  protected async updateFields(primaryKey: any, values: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const docRef = this.getDocumentRef(located);
      if (Object.keys(this.storedKeyFields(located)).length) {
        await this.firestore.runTransaction(async t => {
          await this.readLocated(t, docRef, located);
          t.update(docRef, values);
        });
        return;
      }
      try {
        await docRef.update(values);
      } catch (err) {
        this.translateError(docRef.id, err);
      }
    });
  }

  /** @override */
  async get(primaryKey: any): Promise<any> {
    return this.readAt(primaryKey, async located => {
      const ref = this.getDocumentRef(located);
      const doc = (await ref.get()).data();
      if (!doc) {
        throw new ModelNotFoundError(String(ref.id));
      }
      return this.fromFirestore(doc);
    });
  }

  /** @override */
  async exists(primaryKey: any): Promise<boolean> {
    return this.existsAt(primaryKey, async located => (await this.getDocumentRef(located).get()).exists);
  }

  /** @override */
  async create(data: any, save: boolean = true): Promise<any> {
    // Build the item first: a primary key generated by the model is the document key
    const item = this.buildItem(data);
    if (save !== false) {
      try {
        await this.createAt(item, located => this.getDocumentRef(located).create(toFirestore(item)));
      } catch (err) {
        if (typeof err === "object" && err !== null && "code" in err && err.code === ALREADY_EXISTS) {
          throw new Error(`Already exists: ${this.getPrimaryKey(item).toString()}`);
        }
        throw err;
      }
    }
    return item;
  }

  /**
   * Implement both update and patch
   * @param merge - merge with the existing document (patch) or replace it (update)
   * @param primaryKey - the object or primary key
   * @param data - the data to write
   * @param conditionField - the field to check
   * @param condition - the expected value
   */
  protected async setDocument(
    merge: boolean,
    primaryKey: any,
    data: any,
    conditionField?: string,
    condition?: any
  ): Promise<void> {
    const update = toFirestore(data);
    await this.writeAt(primaryKey, async located => {
      const docRef = this.getDocumentRef(located);
      await this.firestore.runTransaction(async t => {
        const stored = await this.readLocated(t, docRef, located);
        this.checkFirestoreCondition(docRef.id, stored, conditionField, condition);
        t.set(docRef, update, { merge });
      });
    });
  }

  /** @override */
  async update(data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.setDocument(false, data, data, conditionField, condition);
  }

  /** @override */
  async patch(primaryKey: any, data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.setDocument(true, primaryKey, data, conditionField, condition);
  }

  /** @override */
  async delete(primaryKey: any, conditionField?: any, condition?: any): Promise<void> {
    const deleted = this.writeAt(primaryKey, async located => {
      const docRef = this.getDocumentRef(located);
      await this.firestore.runTransaction(async t => {
        const data = await this.readLocated(t, docRef, located).catch(err => {
          // A conditional delete of a missing document is a failed condition
          if (conditionField && err instanceof StoreNotFoundError) {
            throw new UpdateConditionFailError(docRef.id as any, conditionField, condition);
          }
          throw err;
        });
        this.checkFirestoreCondition(docRef.id, data, conditionField, condition);
        t.delete(docRef);
      });
    });
    await deleted.catch(err => {
      // Deleting a missing document is not an error
      if (conditionField || !(err instanceof StoreNotFoundError)) throw err;
    });
  }

  /** @override */
  async removeAttribute(primaryKey: any, attribute: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const docRef = this.getDocumentRef(located);
      await this.firestore.runTransaction(async t => {
        const data = await this.readLocated(t, docRef, located);
        this.checkFirestoreCondition(docRef.id, data, conditionField, condition);
        t.update(docRef, { [attribute]: FieldValue.delete(), ...this.updateDate() });
      });
    });
  }

  /** @override */
  async compareAndSet(
    primaryKey: any,
    path: (string | number)[],
    expected: string,
    value: string
  ): Promise<boolean | undefined> {
    if (path.some(segment => typeof segment === "number")) {
      // Firestore cannot update one item of an array
      return undefined;
    }
    const docRef = this.getDocumentRef(primaryKey);
    const field = new FieldPath(...(path as string[]));
    return this.firestore.runTransaction(async t => {
      const doc = await t.get(docRef);
      if (!doc.exists || doc.get(field) !== expected) {
        return false;
      }
      t.update(docRef, field, value);
      return true;
    });
  }

  /**
   * The `@updatedAt` attribute of the model with the date of the write, for a partial update
   * @returns the field to set, empty when the model tags none
   */
  protected updateDate(): Record<string, Date> {
    const attribute = this.updatedAtAttribute();
    return attribute ? { [attribute]: new Date() } : {};
  }

  /**
   * Firestore keeps dates as Timestamp
   * @override
   */
  protected storedDate(date: Date): unknown {
    return date;
  }

  /** @override */
  async incrementAttributes(primaryKey: any, info: any, _conditionField?: any, _condition?: any): Promise<void> {
    const entries: Array<{ property: string; value: number }> = Array.isArray(info)
      ? info.map((e: any) =>
          typeof e === "string" ? { property: e, value: 1 } : { property: e.property, value: e.value ?? 1 }
        )
      : Object.entries(info).map(([property, value]) => ({ property, value: value as number }));
    const args: any = this.updateDate();
    entries.forEach(p => {
      args[p.property] = FieldValue.increment(p.value);
    });
    await this.updateFields(primaryKey, args);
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
    const prop = String(collection);
    if (index !== undefined) {
      if (!Number.isSafeInteger(index) || index < 0) {
        throw new WebdaError.BadRequest("Collection index must be a non-negative safe integer");
      }
      await this.writeAt(primaryKey, async located => {
        const docRef = this.getDocumentRef(located);
        await this.firestore.runTransaction(async t => {
          const data = await this.readLocated(t, docRef, located);
          const items = Object.prototype.hasOwnProperty.call(data, prop) ? data[prop] : [];
          if (!Array.isArray(items)) throw new WebdaError.BadRequest("Collection must be an array");
          if (itemWriteCondition !== undefined) {
            this.checkFirestoreCondition(docRef.id, items[index], itemWriteConditionField, itemWriteCondition);
          }
          items[index] = toFirestore(item);
          t.update(docRef, { [prop]: items, ...this.updateDate() });
        });
      });
    } else {
      await this.updateFields(primaryKey, { [prop]: FieldValue.arrayUnion(toFirestore(item)), ...this.updateDate() });
    }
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
      const docRef = this.getDocumentRef(located);
      const prop = String(collection);
      await this.firestore.runTransaction(async t => {
        const data = await this.readLocated(t, docRef, located);
        const items: any[] = Array.isArray(data[prop]) ? data[prop] : [];
        if (index < 0 || index >= items.length) {
          return;
        }
        if (itemWriteCondition !== undefined) {
          this.checkFirestoreCondition(docRef.id, items[index], itemWriteConditionField, itemWriteCondition);
        }
        items.splice(index, 1);
        t.update(docRef, { [prop]: items, ...this.updateDate() });
      });
    });
  }

  /**
   * Run a parsed query against Firestore
   *
   * Firestore has strong limitations on what can be queried natively, the part of the
   * query that cannot be translated is applied in memory and returned as `filter`
   *
   * @param parsedQuery - the parsed WebdaQL query
   * @returns the results, the in-memory filter and the continuation token
   */
  async find(parsedQuery: WebdaQL.Query): Promise<FireStoreFindResult<InstanceType<T>>> {
    const offset: number = parseInt(parsedQuery.continuationToken || "0");
    const limit = parsedQuery.limit || 1000;
    let query: FirebaseFirestore.Query<FirebaseFirestore.DocumentData> = this.firestore.collection(this.collection);
    if (offset) {
      query = query.offset(offset);
    }

    const filter = new WebdaQL.AndExpression([]);
    let rangeAttribute: string | undefined;
    let toProcess: WebdaQL.AndExpression;
    if (!(parsedQuery.filter instanceof WebdaQL.AndExpression)) {
      toProcess = new WebdaQL.AndExpression([parsedQuery.filter]);
    } else {
      toProcess = parsedQuery.filter;
    }
    // A FALSE conjunct matches nothing: do not hit Firestore (never fail open)
    if (toProcess.children.some(c => c instanceof WebdaQL.BooleanExpression && !c.value)) {
      return { results: [], filter: true, continuationToken: undefined };
    }
    // A TRUE conjunct is neutral
    toProcess = new WebdaQL.AndExpression(toProcess.children.filter(c => !(c instanceof WebdaQL.BooleanExpression)));
    const queryAttributes = new Set<string>();
    let hasIn = false;
    let hasContains = false;
    toProcess.children.forEach((child: WebdaQL.Expression) => {
      if (!(child instanceof WebdaQL.ComparisonExpression)) {
        // Do not manage OR yet
        filter.children.push(child);
        return;
      }
      if (child.operator === "LIKE") {
        this.log("WARN", "Firebase do not natively have 'LIKE'");
        // LIKE is not managed by Firestore
        filter.children.push(child);
        return;
      }
      if (child.operator === "IS NULL") {
        // Firestore `== null` does not match documents missing the field
        filter.children.push(child);
        return;
      }
      let operator: FirebaseFirestore.WhereFilterOp;
      const attribute = child.attribute.join(".");
      queryAttributes.add(attribute);
      // Translate operators
      if (["=", "IN", "CONTAINS"].includes(child.operator)) {
        // = is permitted on every fields
        if (child.operator === "=") {
          operator = "==";
        } else if (child.operator === "IN") {
          operator = "in";
          if ((<any[]>child.value).length > 10) {
            this.log("WARN", "Firebase cannot have more than 10 values for 'in'");
            filter.children.push(child);
            return;
          }
          if (hasIn) {
            this.log("WARN", "Firebase cannot have two 'in' (IN) clause");
            filter.children.push(child);
            return;
          }
          hasIn = true;
        } else {
          operator = "array-contains";
          if (hasContains) {
            this.log("WARN", "Firebase cannot have two 'array-contains' (CONTAINS) clause");
            filter.children.push(child);
            return;
          }
          hasContains = true;
        }
      } else {
        // Requires compoundIndex
        if (queryAttributes.size > 1 && !this.compoundIndexes[[...queryAttributes.values()].sort().join("/")]) {
          this.log("WARN", "Compound index not defined");
          filter.children.push(child);
          return;
        }
        // Firestore `!= null` matches documents where the field exists and is not null
        const isNotNull = child.operator === "IS NOT NULL";
        if (child.operator !== "!=" && !isNotNull) {
          rangeAttribute ??= attribute;
          // Range need to apply on only one attribute
          if (rangeAttribute !== attribute) {
            filter.children.push(child);
            return;
          }
        }
        operator = isNotNull ? "!=" : <FirebaseFirestore.WhereFilterOp>child.operator;
      }
      query = query.where(attribute, operator, child.operator === "IS NOT NULL" ? null : child.value);
    });

    // OrderBy have quite some complexity with FireStore
    query = this.handleOrderBy(query, parsedQuery.orderBy, rangeAttribute);

    if (!filter.children.length) {
      const res = await query.limit(limit).get();
      return {
        results: res.docs.map(d => this.fromFirestore(d.data())),
        filter: true,
        continuationToken: res.docs.length >= limit ? (offset + limit).toString() : undefined
      };
    }
    // The filter applies to the documents read: a page of the size wanted would be one request per document
    const size = Math.max(limit, FILTERED_PAGE);
    const res = await query.limit(size).get();
    // The documents skipped by an offset are read, and billed, too
    scanBudget()?.take(offset + res.docs.length);
    const results: InstanceType<T>[] = [];
    let read = 0;
    const steps = WebdaQL.evaluationBudget();
    for (const doc of res.docs) {
      const item = this.fromFirestore(doc.data());
      read++;
      if (filter.eval(item, steps) && results.push(item) >= limit) {
        break;
      }
    }
    return {
      results,
      filter,
      continuationToken: read < res.docs.length || res.docs.length >= size ? (offset + read).toString() : undefined
    };
  }

  /**
   * Manage OrderBy complex condition on Firebase
   * @param query - the Firestore query
   * @param orderBy - the requested order
   * @param rangeAttribute - the attribute used in a range condition if any
   * @returns the Firestore query with ordering
   */
  handleOrderBy(
    query: FirebaseFirestore.Query<FirebaseFirestore.DocumentData>,
    orderBy: WebdaQL.OrderBy[] | undefined,
    rangeAttribute: string | undefined
  ): FirebaseFirestore.Query<FirebaseFirestore.DocumentData> {
    // Manage order if index
    if (!orderBy) {
      return query;
    }
    const requiredIndex = orderBy.map(order => order.field).sort();
    let orders: FireStoreIndexOrder | undefined;
    // Require index with multiple ORDER BY
    if (requiredIndex.length > 1) {
      orders = this.compoundIndexes[requiredIndex.join("/")];
      if (!orders) {
        this.log("WARN", "Skip orderBy as we are missing the index");
        return query;
      }
    }
    // Range must be the first orderBy
    if (rangeAttribute) {
      if (
        !orderBy.some(order => {
          // Need to check the permitted orderBy and direction
          if (order.field === rangeAttribute) {
            query = query.orderBy(order.field, <OrderByDirection>order.direction.toLowerCase());
            return true;
          }
          return false;
        })
      ) {
        this.log("WARN", "Skip orderBy as the range attribute is not within ORDER BY expression");
        // If rangeAttribute is not in orderBy then skip the orderBy completely
        return query;
      }
    }
    // Add remaining orderBy from index
    orderBy
      .filter(order => order.field !== rangeAttribute)
      .forEach(order => {
        if (!orders || orders[order.field].has(<OrderByDirection>order.direction.toLowerCase())) {
          query = query.orderBy(order.field, <OrderByDirection>order.direction.toLowerCase());
        } else {
          this.log("WARN", "Skip orderBy as the direction does not match index");
        }
      });
    return query;
  }

  /**
   * Delete in bulk: the generic fallback (matching keys collected up to LIMIT, then deleted one by one with
   * this repository's `delete`), no per-object event. A native Firestore batch write is a follow-up.
   * @override
   */
  async deleteMany(statement: string | WebdaQL.Query, params?: WebdaQL.QueryParameters): Promise<number> {
    return this.deleteManyByKey(statement, params);
  }

  /**
   * Update in bulk: the generic fallback (matching keys collected up to LIMIT, then patched one by one with
   * this repository's `patch`), no per-object event. A native Firestore batch write is a follow-up.
   * @override
   */
  async updateMany(statement: string | WebdaQL.Query, params?: WebdaQL.QueryParameters): Promise<number> {
    return this.updateManyByKey(statement, params);
  }

  /** @override */
  async query(query: string | any): Promise<{ results: InstanceType<T>[]; continuationToken?: string }> {
    // A query object built or changed by code goes back through the grammar before reaching the backend
    const parsed: WebdaQL.Query = typeof query === "string" ? WebdaQL.parse(query) : WebdaQL.normalizeQuery(query);
    // DELETE / UPDATE go to deleteMany / updateMany; a field list is not a projection here
    WebdaQL.assertFilterQuery(parsed);
    const { results, continuationToken } = await this.find(parsed);
    return { results, continuationToken };
  }

  /** @override */
  async *iterate(query: string): AsyncGenerator<InstanceType<T>, any, any> {
    const parsed = WebdaQL.parse(query);
    WebdaQL.assertFilterQuery(parsed);
    parsed.limit ??= 100;
    do {
      const res = await this.find(parsed);
      for (const item of res.results) {
        yield item;
      }
      parsed.continuationToken = res.continuationToken;
    } while (parsed.continuationToken);
  }

  /**
   * Delete every document of the collection (used in tests)
   */
  async clear(): Promise<void> {
    const refs = await this.firestore.collection(this.collection).listDocuments();
    for (let i = 0; i < refs.length; i += 500) {
      const batch = this.firestore.batch();
      refs.slice(i, i + 500).forEach(ref => batch.delete(ref));
      await batch.commit();
    }
  }
}

/**
 * Implement Firebase abstraction within Webda
 *
 * @WebdaModda GoogleCloudFireStore
 */
export default class FireStore<K extends FireStoreParameters = FireStoreParameters> extends Store<K> {
  /**
   * Firestore
   */
  firestore!: Firestore;

  /**
   * Create the Firestore client
   * @override
   */
  computeParameters(): void {
    super.computeParameters();
    this.firestore ??= new Firestore({ ignoreUndefinedProperties: true });
  }

  /**
   * Terminate the Firestore client
   * @override
   */
  async stop(): Promise<void> {
    await this.firestore?.terminate().catch(() => {
      /* already terminated */
    });
    await super.stop();
  }

  /**
   * Each collection is its own keyspace
   * @param model - the model
   * @returns the collection of the model
   * @override
   */
  getKeyspace(model: ModelClass): string {
    return this.resolveCollection(model);
  }

  /**
   * Resolve the collection name for a given model class
   *
   * Resolution order:
   * 1. `parameters.collections[meta.Identifier]` — explicit per-model override
   * 2. `parameters.collection` for the first model configured or when a single model is managed
   * 3. Default — model identifier lowercased with "/" replaced by "_"
   *
   * @param model - the model class
   * @returns the collection name
   */
  resolveCollection(model: ModelClass): string {
    const meta = useModelMetadata(model);
    /* v8 ignore start */
    if (!meta) {
      return this.parameters.collection;
    }
    /* v8 ignore stop */
    if (this.parameters.collections?.[meta.Identifier]) {
      return this.parameters.collections[meta.Identifier];
    }
    if (
      this.parameters.collection &&
      ((this.parameters.models?.length ?? 0) <= 1 || this.parameters.models?.[0] === meta.Identifier)
    ) {
      return this.parameters.collection;
    }
    return meta.Identifier.toLowerCase().replace(/\//g, "_");
  }

  /**
   * Build and return a FireStoreRepository for the given model
   *
   * The result is cached per model class via `@InstanceCache`.
   * @param model - the model class
   * @returns a repository backed by Firestore
   */
  @InstanceCache()
  getRepository<T extends ModelClass>(model: T): Repository<T> {
    const meta = useModelMetadata(model);
    this.firestore ??= new Firestore({ ignoreUndefinedProperties: true });
    const inner = new FireStoreRepository<T>(
      model,
      meta.PrimaryKey,
      this.firestore,
      this.resolveCollection(model),
      this.parameters.compoundIndexes,
      (level, ...args) => this.log(level, ...args),
      meta.PrimaryKeySeparator
    );
    // Wrap in EventRepository so typed CRUD events fire; consumers reach them
    // via useRepository(model).on(...).
    return new EventRepository<T>(model, meta.PrimaryKey, inner, meta.PrimaryKeySeparator) as unknown as Repository<T>;
  }

  /**
   * Return the underlying FireStoreRepository for each model this store manages
   * @returns the per-model FireStoreRepository instances
   */
  getRepositories(): FireStoreRepository<any>[] {
    const repos: FireStoreRepository<any>[] = [];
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
      repos.push((repo.repository ?? repo) as FireStoreRepository<any>);
    }
    return repos;
  }

  /**
   * Delete every document of the managed collections (used in tests)
   */
  async __clean(): Promise<void> {
    const done = new Set<string>();
    for (const repo of this.getRepositories()) {
      if (done.has(repo.getCollection())) {
        continue;
      }
      done.add(repo.getCollection());
      await repo.clear();
    }
  }
}

export { FireStore };
