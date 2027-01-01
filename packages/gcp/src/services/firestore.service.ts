import {
  DocumentReference,
  DocumentSnapshot,
  FieldPath,
  FieldValue,
  Filter,
  Firestore,
  GeoPoint,
  OrderByDirection,
  Timestamp,
  Transaction,
  VectorValue
} from "@google-cloud/firestore";
import {
  AlreadyExistsError,
  Command,
  RawRowNotFound,
  EventRepository,
  InstanceCache,
  MemoryRepository,
  scanBudget,
  ScanLimitError,
  Store,
  InvalidKeyError,
  InvalidPageTokenError,
  ModelNotFoundError,
  NotANumberError,
  StoreNotFoundError,
  StoreParameters,
  WebdaError,
  UpdateConditionFailError,
  useModelMetadata,
  keyToken,
  readPageToken,
  readPatch,
  withStoredForm,
  writesOn
} from "@webda/core";
import type { MigratableStore, ModelClass, RawPage, RawPatch, RawTable, Repository } from "@webda/core";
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
  /**
   * Firestore cannot apply the ORDER BY of the query: nothing was read
   */
  unsorted?: true;
}

/**
 * The date an ISO 8601 text writes, as `Date.toISOString()` does
 * @param value - the value of a comparison
 * @returns the date, undefined for any other value
 */
function isoDate(value: unknown): Date | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return undefined;
  }
  const date = new Date(value);
  return isNaN(date.getTime()) ? undefined : date;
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
 * Firestore error code for a query it cannot run, for example with too many combinations of values
 */
const INVALID_ARGUMENT = 3;
/**
 * Firestore error code for a query without its composite index
 */
const FAILED_PRECONDITION = 9;
/**
 * Values Firestore accepts in one `in`
 */
const MAX_IN_VALUES = 30;
/**
 * Time the types stored in a shared collection are kept, in ms
 */
const STORED_TYPES_TTL = 10000;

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
}

/**
 * Recursively convert a value to what Firestore can store
 *
 * Dates are kept as is (Firestore stores them as Timestamp), objects exposing a
 * `toJSON` (models, binaries) are serialized first, functions and undefined are dropped. It is the stored form of the
 * value: the critical attributes of the objects are part of it.
 *
 * @param value - the value to convert
 * @returns the Firestore compatible value
 */
export function toFirestore(value: any): any {
  return withStoredForm(() => toFirestoreValue(value));
}

/**
 * Convert a value and what it holds, see {@link toFirestore}
 * @param value - the value to convert
 * @returns the Firestore compatible value
 */
function toFirestoreValue(value: any): any {
  if (value === undefined || value === null || value instanceof Date) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(v => toFirestoreValue(v));
  }
  if (typeof value === "object") {
    if (typeof value.toJSON === "function") {
      const json = value.toJSON();
      if (json !== value) {
        return toFirestoreValue(json);
      }
    }
    const res: Record<string, any> = {};
    for (const key of Object.keys(value)) {
      if (value[key] === undefined || typeof value[key] === "function") {
        continue;
      }
      res[key] = toFirestoreValue(value[key]);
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
 * Continuation token of the versions paging by offset: the part of an ordered query read in two, `t` for a query
 * filtered on the type, and the number of documents to skip
 */
const OFFSET_TOKEN = /^([nv]?)(t?)(\d{1,15})$/;

/**
 * A field a query is sorted by, the key of the document when `field` is not a text
 */
export type FireStoreOrder = { field: string | FieldPath; direction: OrderByDirection };

/**
 * Where a page starts: after the values of a document for the fields the query is sorted by, its key last, or after a
 * number of documents for a token of the versions paging by offset
 */
export type FireStorePageStart = { offset: number; after?: unknown[] };

/**
 * Write a value of a document in a continuation token, with its Firestore type
 * @param value - the value
 * @returns what JSON keeps of it: an object has one key, naming its type
 */
export function toCursorValue(value: any): unknown {
  if (value instanceof Timestamp) return { $t: [value.seconds, value.nanoseconds] };
  if (typeof value === "number" && !Number.isFinite(value)) return { $n: String(value) };
  if (Array.isArray(value)) return value.map(toCursorValue);
  if (value instanceof Uint8Array) return { $b: Buffer.from(value).toString("base64") };
  if (value instanceof GeoPoint) return { $g: [value.latitude, value.longitude] };
  if (value instanceof DocumentReference) return { $r: value.path };
  if (value instanceof VectorValue) return { $v: value.toArray() };
  if (typeof value === "object" && value !== null) {
    return { $m: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toCursorValue(item)])) };
  }
  return value;
}

/**
 * Read a value written by {@link toCursorValue}
 * @param value - the value of the token
 * @param firestore - the client, for a reference to a document
 * @returns the value to give to a cursor of Firestore
 * @throws on any other value
 */
export function fromCursorValue(value: any, firestore: Firestore): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(item => fromCursorValue(item, firestore));
  const [[type, content]] = Object.entries<any>(value);
  switch (type) {
    case "$t":
      return new Timestamp(content[0], content[1]);
    case "$n":
      return Number(content);
    case "$b":
      return Buffer.from(content, "base64");
    case "$g":
      return new GeoPoint(content[0], content[1]);
    case "$r":
      return firestore.doc(content);
    case "$v":
      return FieldValue.vector(content);
    case "$m":
      return Object.fromEntries(Object.entries(content).map(([key, item]) => [key, fromCursorValue(item, firestore)]));
  }
  throw new InvalidPageTokenError();
}

/** Field holding the identifier of the class of a document */
const TYPE_FIELD = "__type";

/**
 * The `__type` stored in a document
 * @param data - the document data
 * @returns the type, undefined for an untyped document
 */
function storedType(data: any): string | undefined {
  const type = data[TYPE_FIELD];
  return typeof type === "string" && type !== "" ? type : undefined;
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
   * Deserialize a Firestore document into a model instance, of the class its `__type` resolves to
   * @param data - the document data
   * @returns the model instance
   */
  protected fromFirestore(data: any): InstanceType<T> {
    const type = storedType(data);
    const instance = this.hydratePlainRow(giveDatesBack(data));
    Object.defineProperty(instance, TYPE_FIELD, {
      value: this.currentTypeOf(instance, type),
      enumerable: false,
      configurable: true,
      writable: true
    });
    return instance;
  }

  /**
   * Convert an object to the document stored in Firestore
   * @param data - the model instance or raw data
   * @param type - the type to stamp, undefined for none
   * @returns the document
   */
  protected toDocument(data: any, type: string | undefined): any {
    const doc = toFirestore(data);
    // A type found in the data is never trusted
    delete doc[TYPE_FIELD];
    if (type) {
      doc[TYPE_FIELD] = type;
    }
    return doc;
  }

  /**
   * The type stored in a document as it is written over, see `writtenType`: a document without type stays without
   * @param data - the stored document
   * @param declared - the type of the object written, undefined for plain data
   * @returns the type, undefined when it is not known
   */
  protected keptType(data: any, declared?: string): string | undefined {
    return this.writtenType(storedType(data), declared);
  }

  /**
   * Whether several models keep their documents in the collection, set by the store
   * @returns true when nothing tells the model of an untyped document
   */
  isShared: () => boolean = () => true;

  /**
   * Types stored in the collection, see {@link storedTypes}
   */
  private types?: { until: number; value: Promise<{ types: string[]; untyped: boolean }> };

  /**
   * Queries already reported as missing an index
   */
  private readonly missingIndexes = new Set<string>();

  /**
   * The distinct types stored in the collection, read one document each, and whether some documents have none
   *
   * Kept for a few seconds: meanwhile a document written without type by an earlier version is not listed.
   * @returns the types
   */
  protected storedTypes(): Promise<{ types: string[]; untyped: boolean }> {
    if (!this.types || this.types.until < Date.now()) {
      const read = async () => {
        const collection = this.firestore.collection(this.collection);
        const typed = collection.orderBy(TYPE_FIELD);
        const [all, some] = await Promise.all([collection.count().get(), typed.count().get()]);
        const types: string[] = [];
        let untyped = all.data().count !== some.data().count;
        for (let page = await typed.limit(1).get(); page.docs.length;) {
          const type = page.docs[0].data()[TYPE_FIELD];
          if (storedType({ [TYPE_FIELD]: type })) types.push(type);
          else untyped = true;
          page = await typed.startAfter(type).limit(1).get();
        }
        return { types, untyped };
      };
      const types = { until: Date.now() + STORED_TYPES_TTL, value: read() };
      types.value.catch(() => (this.types = undefined));
      this.types = types;
    }
    return this.types.value;
  }

  /**
   * Stored types a query of this model has to match in a shared collection
   * @param force - whether to leave out the documents without type, as the previous page did
   * @returns the types, undefined when Firestore cannot filter on them: an untyped document is never found this way
   */
  protected async queriedTypes(force: boolean): Promise<string[] | undefined> {
    const current = this.buildClassFilterIdentifiers();
    if (!current || (!force && !this.isShared())) {
      return undefined;
    }
    const { types, untyped } = await this.storedTypes();
    if (!force && untyped && this.belongsToModel(undefined)) {
      return undefined;
    }
    const queried = [...new Set([...current, ...types.filter(type => this.belongsToModel(type))])];
    return queried.length <= MAX_IN_VALUES ? queried : undefined;
  }

  /**
   * Read the documents of this model, page by page: each document of the query is read once at most
   *
   * It stops once `limit` documents of this model were read, or when the {@link scanBudget} of a client query is
   * exhausted: with `accepts`, or among the documents of other models, there can be fewer results, or none.
   *
   * The page after it starts after the last document read, whatever is deleted or created meanwhile.
   * @param query - the Firestore query, sorted by `orders`
   * @param orders - every field the query is sorted by, the key of the documents last
   * @param start - where the page starts
   * @param limit - documents to return
   * @param accepts - the part of the query applied on the documents read, undefined when Firestore applies all of it
   * @returns the objects, and the values of the last document read for `orders` when there may be more
   * @throws InvalidPageTokenError when `start` is not a place in this query
   */
  protected async readDocuments(
    query: FirebaseFirestore.Query<FirebaseFirestore.DocumentData>,
    orders: FireStoreOrder[],
    start: FireStorePageStart,
    limit: number,
    accepts?: (item: InstanceType<T>) => boolean
  ): Promise<{ items: InstanceType<T>[]; next?: unknown[] }> {
    const budget = scanBudget();
    const items: InstanceType<T>[] = [];
    const { offset, after } = start;
    let from = offset ? query.offset(offset) : query;
    if (after) {
      const key = after[after.length - 1];
      if (after.length !== orders.length || typeof key !== "string" || key === "") {
        throw new InvalidPageTokenError();
      }
      try {
        from = query.startAfter(...after);
      } catch {
        // Not the key of a document
        throw new InvalidPageTokenError();
      }
    }
    let last: DocumentSnapshot;
    const next = () => orders.map(({ field }) => (typeof field === "string" ? last.get(field) : last.id));
    let own = 0;
    // A page of the size wanted would be one request per document when they are filtered here
    let size = accepts ? Math.max(limit, FILTERED_PAGE) : limit;
    let page = await from.limit(size).get();
    // The documents skipped by an offset are read, and billed, too
    if (offset > 0) budget?.take(offset);
    for (;;) {
      if (accepts) budget?.take(page.docs.length);
      for (const doc of page.docs) {
        last = doc;
        const data = doc.data();
        if (!this.belongsToModel(storedType(data))) {
          if (!accepts) budget?.take(1);
          continue;
        }
        own++;
        const item = this.fromFirestore(data);
        if ((!accepts || accepts(item)) && items.push(item) >= limit) {
          return { items, next: next() };
        }
      }
      if (page.docs.length < size) {
        return { items };
      }
      if (own >= limit || budget?.exhausted) {
        return { items, next: next() };
      }
      // A small limit does not read the other models a few documents at a time
      size = Math.max(limit, FILTERED_PAGE);
      page = await query
        .startAfter(page.docs[page.docs.length - 1])
        .limit(size)
        .get();
    }
  }

  /**
   * Whether a document is the one of a key of this model: neither the one of another model sharing the collection, nor
   * the one of another key stored under the same former string form
   * @param located - the key given by `writeAt()`
   * @param data - the document read, undefined when it does not exist
   * @returns true when it is
   */
  protected isDocumentOf(located: any, data: any): boolean {
    return (
      data !== undefined &&
      this.reachesRow(storedType(data)) &&
      this.holdsLocated(located, () => this.fromFirestore(data))
    );
  }

  /**
   * Read a document of this model, and write it when its condition holds, in one transaction: Firestore runs it again
   * when the document changes meanwhile
   * @param primaryKey - the object or primary key
   * @param conditionField - the field to check, dotted for a nested one
   * @param condition - the expected value, `undefined` or `null` for an absent field
   * @param write - the write, given the stored document
   */
  protected async writeDocument(
    primaryKey: any,
    conditionField: any,
    condition: any,
    write: (transaction: Transaction, ref: DocumentReference, data: any) => void
  ): Promise<void> {
    await this.writeAt(primaryKey, async located => {
      const ref = this.getDocumentRef(located);
      await this.firestore.runTransaction(async t => {
        const data = (await t.get(ref)).data();
        if (!this.isDocumentOf(located, data)) {
          throw conditionField
            ? new UpdateConditionFailError(ref.id as any, String(conditionField), condition)
            : new StoreNotFoundError(ref.id as any, this.collection);
        }
        if (conditionField && !this.matchesCondition(giveDatesBack(data), conditionField, condition)) {
          throw new UpdateConditionFailError(ref.id as any, String(conditionField), condition);
        }
        write(t, ref, data);
      });
    });
  }

  /** @override */
  async get(primaryKey: any): Promise<any> {
    return this.readAt(primaryKey, async located => {
      const ref = this.getDocumentRef(located);
      const doc = (await ref.get()).data();
      if (!doc || !this.reachesRow(storedType(doc))) {
        throw new ModelNotFoundError(String(ref.id));
      }
      return this.fromFirestore(doc);
    });
  }

  /**
   * One `getAll` per group of keys
   * @override
   */
  async getMany(primaryKeys: any[]): Promise<any[]> {
    return this.getByGroups(
      primaryKeys,
      async (keys, group) => {
        const snapshots = await this.firestore.getAll(...group.map(primaryKey => this.getDocumentRef(primaryKey)));
        const found = new Map<string, DocumentSnapshot>();
        snapshots.forEach((snapshot, i) => {
          const doc = snapshot.data();
          if (doc && this.reachesRow(storedType(doc))) {
            found.set(keys[i], snapshot);
          }
        });
        return found;
      },
      snapshot => this.fromFirestore(snapshot.data()),
      // A snapshot decodes its data again for each caller
      { copy: snapshot => snapshot }
    );
  }

  /** @override */
  async storedTypeAt(primaryKey: any): Promise<string | null | undefined> {
    const doc = (await this.getDocumentRef(primaryKey).get()).data();
    return doc && (storedType(doc) ?? null);
  }

  /** @override */
  async discardRow(primaryKey: any, type: string | null): Promise<void> {
    const ref = this.getDocumentRef(primaryKey);
    await this.firestore.runTransaction(async t => {
      const doc = (await t.get(ref)).data();
      if (doc && (storedType(doc) ?? null) === type) {
        t.delete(ref);
      }
    });
  }

  /** @override */
  async exists(primaryKey: any): Promise<boolean> {
    return this.existsAt(primaryKey, async located => {
      const doc = (await this.getDocumentRef(located).get()).data();
      return doc !== undefined && this.reachesRow(storedType(doc));
    });
  }

  /** @override */
  async create(data: any, save: boolean = true): Promise<any> {
    // Build the item first: a primary key generated by the model is the document key
    const item = this.buildItem(data);
    if (save !== false) {
      try {
        await this.createAt(item, located =>
          this.getDocumentRef(located).create(this.toDocument(item, this.declaredType(item)))
        );
      } catch (err) {
        if (typeof err === "object" && err !== null && "code" in err && err.code === ALREADY_EXISTS) {
          throw new AlreadyExistsError(this.getPrimaryKey(item).toString());
        }
        throw err;
      }
    }
    return item;
  }

  /** @override */
  async update(data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeDocument(data, conditionField, condition, (t, ref, stored) => {
      t.set(ref, this.toDocument(data, this.keptType(stored, this.declaredType(data))));
    });
  }

  /** @override */
  async patch(primaryKey: any, data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeDocument(primaryKey, conditionField, condition, (t, ref, stored) => {
      const { attributes, removed, paths } = readPatch(data ?? {});
      const document = this.toDocument(attributes, this.keptType(stored));
      // A field written by its path is replaced, and the maps missing on its way created: a merge would keep the keys
      // that an object lost
      const writes: any[] = [];
      for (const name of Object.keys(document)) {
        writes.push(new FieldPath(name), document[name]);
      }
      // What is on the way of a path and is not a map is replaced by one, and nothing is removed from it: decided
      // here, from the document the transaction read
      for (const { path, value } of writesOn(paths, stored).writes) {
        writes.push(new FieldPath(...path), value === undefined ? FieldValue.delete() : toFirestore({ value }).value);
      }
      for (const name of removed) writes.push(new FieldPath(name), FieldValue.delete());
      if (writes.length) t.update(ref, writes[0], writes[1], ...writes.slice(2));
    });
  }

  /** @override */
  async delete(primaryKey: any, conditionField?: any, condition?: any): Promise<void> {
    try {
      await this.writeDocument(primaryKey, conditionField, condition, (t, ref) => {
        t.delete(ref);
      });
    } catch (err) {
      // Deleting a missing document is not an error, unless it had to hold a value
      if (!(err instanceof StoreNotFoundError)) {
        throw err;
      }
    }
  }

  /** @override */
  async removeAttribute(primaryKey: any, attribute: any, conditionField?: any, condition?: any): Promise<void> {
    await this.writeDocument(primaryKey, conditionField, condition, (t, ref) => {
      t.update(ref, { [attribute]: FieldValue.delete(), ...this.updateDate() });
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
    return this.setAt(primaryKey, async located => {
      const docRef = this.getDocumentRef(located);
      const field = new FieldPath(...(path as string[]));
      return this.firestore.runTransaction(async t => {
        const doc = await t.get(docRef);
        if (!this.isDocumentOf(located, doc.data()) || doc.get(field) !== expected) {
          return false;
        }
        t.update(docRef, field, value);
        return true;
      });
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
  async incrementAttributes(primaryKey: any, info: any, conditionField?: any, condition?: any): Promise<void> {
    const entries: Array<{ property: string; value: number }> = Array.isArray(info)
      ? info.map((e: any) =>
          typeof e === "string" ? { property: e, value: 1 } : { property: e.property, value: e.value ?? 1 }
        )
      : Object.entries(info).map(([property, value]) => ({ property, value: value as number }));
    const args: any = this.updateDate();
    entries.forEach(p => {
      args[p.property] = FieldValue.increment(p.value);
    });
    await this.writeDocument(primaryKey, conditionField, condition, (t, ref, data) => {
      // Firestore replaces a value that is not a number by the increment
      for (const { property } of entries) {
        const current = property.split(".").reduce((holder, key) => holder?.[key], data);
        if (current !== undefined && current !== null && typeof current !== "number") {
          throw new NotANumberError(property);
        }
      }
      t.update(ref, args);
    });
  }

  /**
   * Change a collection when the condition on its item holds, in one transaction
   * @param primaryKey - the object or primary key
   * @param prop - the collection
   * @param index - the index of the item, undefined to append
   * @param field - the field of the item to check
   * @param expected - the expected value
   * @param change - changes the items in place, given what is stored, returns false to write nothing
   */
  protected async writeCollection(
    primaryKey: any,
    prop: string,
    index: number | undefined,
    field: any,
    expected: any,
    change: (items: any[], stored: any) => boolean
  ): Promise<void> {
    await this.writeDocument(primaryKey, undefined, undefined, (t, ref, data) => {
      const stored = Object.prototype.hasOwnProperty.call(data, prop) ? data[prop] : [];
      const items: any[] = Array.isArray(stored) ? stored : [];
      if (!this.matchesItemCondition(giveDatesBack(items), index, field, expected)) {
        throw new UpdateConditionFailError(ref.id as any, String(field), expected);
      }
      if (change(items, stored)) {
        t.update(ref, { [prop]: items, ...this.updateDate() });
      }
    }).catch(err => {
      // The condition of an item does not hold without its object
      throw err instanceof StoreNotFoundError && this.hasItemCondition(field, expected)
        ? new UpdateConditionFailError(err.key as any, String(field), expected)
        : err;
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
    if (index !== undefined && (!Number.isSafeInteger(index) || index < 0)) {
      throw new WebdaError.BadRequest("Collection index must be a non-negative safe integer");
    }
    const change = (items: any[], stored: any) => {
      if (items !== stored) throw new WebdaError.BadRequest("Collection must be an array");
      items[index ?? items.length] = toFirestore(item);
      return true;
    };
    await this.writeCollection(
      primaryKey,
      String(collection),
      index,
      itemWriteConditionField,
      itemWriteCondition,
      change
    );
  }

  /** @override */
  async deleteItemFromCollection(
    primaryKey: any,
    collection: any,
    index: number,
    itemWriteConditionField?: any,
    itemWriteCondition?: any
  ): Promise<void> {
    const change = (items: any[]) => {
      if (index < 0 || index >= items.length) {
        return false;
      }
      items.splice(index, 1);
      return true;
    };
    await this.writeCollection(
      primaryKey,
      String(collection),
      index,
      itemWriteConditionField,
      itemWriteCondition,
      change
    );
  }

  /**
   * Run a parsed query against Firestore
   *
   * Firestore has strong limitations on what can be queried natively, the part of the
   * query that cannot be translated is applied in memory and returned as `filter`
   *
   * The documents of the other models of the collection are left out before the limit applies. Firestore filters on
   * `__type`, which takes a composite index for a query with a range or a sort. Without the index, or while untyped
   * documents belong to this model, pages are read until enough documents of this model are found.
   *
   * Firestore leaves out of an ordered query the documents without the ordered field. The first page of an `ORDER BY`
   * counts them, unless the filter Firestore applies is on the same field. When there are some, the query on one
   * field is read in two parts: the documents without a value (`null` or no field), found by reading every document
   * of the query in the order of the keys, come before the other ones when ascending, and after them when descending
   * (see {@link lastWithoutValue}); the token names the part (`n` or `v`). With several fields, the query is sorted
   * here (`unsorted`).
   *
   * A page starts after the last document the previous one read: its token holds the values of that document for the
   * fields Firestore sorts the query by, its key last (see {@link pageStart}).
   *
   * @param parsedQuery - the parsed WebdaQL query
   * @returns the results, the in-memory filter and the continuation token
   */
  async find(parsedQuery: WebdaQL.Query): Promise<FireStoreFindResult<InstanceType<T>>> {
    const token = parsedQuery.continuationToken || "";
    const { part, typed: typedToken, ...start } = this.pageStart(token);
    const limit = parsedQuery.limit ?? 1000;
    if (limit === 0) {
      return { results: [], filter: true, continuationToken: undefined };
    }
    let query: FirebaseFirestore.Query<FirebaseFirestore.DocumentData> = this.firestore.collection(this.collection);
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
    const filteredAttributes = new Set<string>();
    const inequalities = new Set<string>();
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
      // A date is stored as a timestamp, and compares with the ISO 8601 text of a query as that date
      const date = ["==", "<", "<=", ">", ">="].includes(operator) ? isoDate(child.value) : undefined;
      filteredAttributes.add(attribute);
      if (!["==", "in", "array-contains"].includes(operator)) inequalities.add(attribute);
      query = date
        ? query.where(
            Filter.or(Filter.where(attribute, operator, child.value), Filter.where(attribute, operator, date))
          )
        : query.where(attribute, operator, child.operator === "IS NOT NULL" ? null : child.value);
    });

    // OrderBy have quite some complexity with FireStore
    const ordered = this.handleOrderBy(query, parsedQuery.orderBy, rangeAttribute);
    const unsorted: FireStoreFindResult<InstanceType<T>> = { results: [], filter: true, unsorted: true };
    if (!ordered) {
      return unsorted;
    }
    const orderBy = parsedQuery.orderBy ?? [];
    // Firestore only finds the documents with the fields it filters on
    const sparse = orderBy.some(order => !filteredAttributes.has(order.field));
    const [single] = orderBy.length === 1 && sparse ? orderBy : [];
    if (part && !single) {
      throw new InvalidPageTokenError();
    }

    // Applied here on the documents read
    const steps = WebdaQL.evaluationBudget();
    const accepts = filter.children.length ? (item: InstanceType<T>) => filter.eval(item, steps) : undefined;
    // The key of the documents makes a place of the values of one of them, in the query and without its order
    const sortedBy = this.keyOrder(orderBy, rangeAttribute, inequalities);
    const keyedBy = this.keyOrder([], undefined, inequalities);
    const read = async (types?: string[]): Promise<FireStoreFindResult<InstanceType<T>>> => {
      const scoped = (scope: typeof query) => (types ? scope.where(TYPE_FIELD, "in", types) : scope);
      // The fields Firestore sorts by without being asked to are named: a cursor gives a value for each of them
      const keyed = (scope: typeof query, orders: FireStoreOrder[], applied: number = 0) =>
        orders.slice(applied).reduce((sorted, { field, direction }) => sorted.orderBy(field, direction), scoped(scope));
      const result = (
        results: InstanceType<T>[],
        place: string = "",
        next?: unknown[]
      ): FireStoreFindResult<InstanceType<T>> => ({
        results,
        filter: accepts ? filter : true,
        continuationToken: next && keyToken([place, JSON.stringify(next.map(toCursorValue))])
      });
      const lacking = async () => {
        const [all, sorted] = await Promise.all([scoped(query).count().get(), scoped(ordered).count().get()]);
        return all.data().count !== sorted.data().count;
      };
      // The pages of a query sorted here count its results: each of them has to find it is
      if (sparse && !single && (await lacking())) {
        return unsorted;
      }
      const ascending = single?.direction === "ASC";
      const sorted = keyed(ordered, sortedBy, orderBy.length);
      let current = part || (single && !token && (await lacking()) ? (ascending ? "n" : "v") : "");
      if (!current) {
        const { items, next } = await this.readDocuments(sorted, sortedBy, start, limit, accepts);
        return result(items, "", next);
      }
      const path = single.field.split(".");
      const empty = (item: InstanceType<T>) =>
        (WebdaQL.ComparisonExpression.getAttributeValue(item, path) ?? null) === null && (!accepts || accepts(item));
      const valued = ascending ? sorted.startAfter(null) : sorted.endBefore(null);
      const last = ascending ? "v" : "n";
      const items: InstanceType<T>[] = [];
      for (let from: FireStorePageStart = start; ; from = { offset: 0 }, current = last) {
        const size = limit - items.length;
        const page =
          current === "v"
            ? await this.readDocuments(valued, sortedBy, from, size, accepts)
            : ascending
              ? await this.readDocuments(keyed(query, keyedBy), keyedBy, from, size, empty)
              : await this.lastWithoutValue(parsedQuery, single.field, from, size);
        items.push(...page.items);
        if (page.next !== undefined) {
          return result(items, current, page.next);
        }
        if (current === last) {
          return result(items);
        }
      }
    };
    // A number of documents is one of the query of the page before, filtered on the type or not
    const types = !start.offset || typedToken ? await this.queriedTypes(typedToken) : undefined;
    if (types) {
      try {
        return await read(types);
      } catch (err: any) {
        // The offset of a typed page has no meaning without the filter
        if (typedToken || ![FAILED_PRECONDITION, INVALID_ARGUMENT].includes(err?.code)) {
          throw err;
        }
        this.reportMissingIndex(parsedQuery, err);
      }
    }
    try {
      return await read();
    } catch (err: any) {
      if (!orderBy.length || err?.code !== FAILED_PRECONDITION) {
        throw err;
      }
      this.reportMissingOrder(orderBy, err);
      return unsorted;
    }
  }

  /**
   * A page of the documents of a query without a value for a field, by descending key: the end of a descending order
   *
   * Firestore has no descending scan of the keys: all these documents are read, for each of their pages.
   * @param query - the query
   * @param field - the ordered field
   * @param start - where the page starts: after a key, or a number of documents
   * @param limit - documents to return
   * @returns the documents, and the key of the last one when there are more
   * @throws ScanLimitError when the query of a client reads more than its scan budget
   * @throws InvalidPageTokenError when `start` is not a key
   */
  protected async lastWithoutValue(
    query: WebdaQL.Query,
    field: string,
    start: FireStorePageStart,
    limit: number
  ): Promise<{ items: InstanceType<T>[]; next?: unknown[] }> {
    const { offset, after } = start;
    if (after && (after.length !== 1 || typeof after[0] !== "string")) {
      throw new InvalidPageTokenError();
    }
    const before = after?.[0] as string | undefined;
    const conditions = query.filter instanceof WebdaQL.AndExpression ? query.filter.children : [query.filter];
    const without = WebdaQL.parse(`${field} IS NULL`).filter;
    const all = await this.findAll({ ...query, filter: new WebdaQL.AndExpression([...conditions, without]) });
    const byKey = new Map(all.map(item => [String(this.getPrimaryKey(item as any)), item]));
    const keys = [...byKey.keys()]
      .filter(key => before === undefined || key < before)
      .sort()
      .reverse();
    const page = keys.slice(offset, offset + limit);
    return {
      items: page.map(key => byKey.get(key)!),
      next: keys.length > offset + limit ? [page[page.length - 1]] : undefined
    };
  }

  /**
   * Read a continuation token
   *
   * A token holds the part of an ordered query read in two (`n`, `v` or none), and the values of the last document
   * read by the page before. A token of the versions paging by offset is read as before: a number of documents to
   * skip, which misses a document for each one deleted since.
   * @param token - the token, empty for the first page
   * @returns the part, where the page starts, and whether an offset is one of the query filtered on the type
   * @throws InvalidPageTokenError for any other token
   */
  protected pageStart(token: string): FireStorePageStart & { part: string; typed: boolean } {
    const [, place = "", typed, offset = "0"] = OFFSET_TOKEN.exec(token) ?? [];
    if (!token || typed !== undefined) {
      return { part: place, typed: typed === "t", offset: Number(offset) };
    }
    const [part, values] = readPageToken(token, 2).after!;
    if (!["", "n", "v"].includes(part)) {
      throw new InvalidPageTokenError();
    }
    try {
      const after = (JSON.parse(values) as unknown[]).map(value => fromCursorValue(value, this.firestore));
      return { part, typed: false, offset: 0, after };
    } catch {
      throw new InvalidPageTokenError();
    }
  }

  /**
   * Every field Firestore sorts a query by: the fields of its `ORDER BY` as {@link handleOrderBy} applies them, then
   * the other fields it filters with an inequality, then the key of the documents, in the direction of the last field
   * @param orderBy - the requested order
   * @param rangeAttribute - the attribute used in a range condition if any
   * @param inequalities - the fields Firestore filters with an inequality
   * @returns the fields
   */
  protected keyOrder(
    orderBy: WebdaQL.OrderBy[],
    rangeAttribute: string | undefined,
    inequalities: Set<string>
  ): FireStoreOrder[] {
    const fields = [...orderBy].sort((a, b) => +(b.field === rangeAttribute) - +(a.field === rangeAttribute));
    const direction = <OrderByDirection>(fields[fields.length - 1]?.direction ?? "ASC").toLowerCase();
    const ordered = new Set(fields.map(order => order.field));
    return [
      ...fields.map(order => ({ field: order.field, direction: <OrderByDirection>order.direction.toLowerCase() })),
      ...[...inequalities]
        .filter(field => !ordered.has(field))
        .sort()
        .map(field => ({ field, direction })),
      { field: FieldPath.documentId(), direction }
    ];
  }

  /**
   * Warn once per order that Firestore has no index for it: the query is sorted here
   * @param orderBy - the order
   * @param err - the error of Firestore, with the link creating the index
   */
  protected reportMissingOrder(orderBy: WebdaQL.OrderBy[], err: any): void {
    const key = orderBy.map(({ field, direction }) => `${field} ${direction}`).join(", ");
    if (this.missingIndexes.has(key)) {
      return;
    }
    this.missingIndexes.add(key);
    this.log(
      "WARN",
      `ORDER BY ${key} is applied on the documents read from collection ${this.collection}: every match is read for ` +
        `each page. Create the index of the query: ${err.message}`
    );
  }

  /**
   * Warn once per kind of query that Firestore cannot filter on the type
   * @param query - the query
   * @param err - the error of Firestore, with the link creating the index
   */
  protected reportMissingIndex(query: WebdaQL.Query, err: any): void {
    const fields = [TYPE_FIELD, ...(query.orderBy ?? []).map(({ field, direction }) => `${field} ${direction}`)];
    const key = fields.join(", ");
    if (this.missingIndexes.has(key)) {
      return;
    }
    this.missingIndexes.add(key);
    this.log(
      "WARN",
      `Collection ${this.collection} is shared by several models and cannot be filtered on ${TYPE_FIELD} for a query: ` +
        `the documents of the other models are read too. Create the composite index (${key}, and the fields of the ` +
        `filter) or give the model its own collection: ${err.message}`
    );
  }

  /**
   * Manage OrderBy complex condition on Firebase
   *
   * Firestore sorts the documents with the same values by their key, in the direction of the last field: it is the
   * order of this store, whatever sorts. It leaves out the documents without an ordered field, see {@link find}.
   * @param query - the Firestore query
   * @param orderBy - the requested order
   * @param rangeAttribute - the attribute used in a range condition if any
   * @returns the Firestore query with ordering, undefined when Firestore cannot apply this order: it is never skipped,
   *   the results are then sorted here (see {@link MemoryRepository.sortedPage})
   */
  handleOrderBy(
    query: FirebaseFirestore.Query<FirebaseFirestore.DocumentData>,
    orderBy: WebdaQL.OrderBy[] | undefined,
    rangeAttribute: string | undefined
  ): FirebaseFirestore.Query<FirebaseFirestore.DocumentData> | undefined {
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
        this.log("WARN", "ORDER BY is applied on the documents read: the compound index is missing");
        return undefined;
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
        this.log("WARN", "ORDER BY is applied on the documents read: the range attribute is not within it");
        return undefined;
      }
    }
    // Add remaining orderBy from index
    for (const order of orderBy.filter(order => order.field !== rangeAttribute)) {
      if (orders && !orders[order.field].has(<OrderByDirection>order.direction.toLowerCase())) {
        this.log("WARN", "ORDER BY is applied on the documents read: its direction does not match the index");
        return undefined;
      }
      query = query.orderBy(order.field, <OrderByDirection>order.direction.toLowerCase());
    }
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
    const { results, continuationToken, unsorted } = await this.find(parsed);
    if (unsorted) {
      return this.sortedPage(parsed as any, () => this.findAll(parsed), "direction");
    }
    return { results, continuationToken };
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
    let continuationToken: string | undefined;
    do {
      const page = await this.find({
        ...query,
        filter: query.filter,
        orderBy: undefined,
        limit: 1000,
        continuationToken
      });
      results.push(...page.results);
      continuationToken = page.continuationToken;
      // The documents Firestore filters are not counted by the budget
      if (budget && (results.length > budget.limits.maxItems || (continuationToken && budget.exhausted))) {
        throw new ScanLimitError(`ORDER BY on more than ${budget.limits.maxItems} objects`);
      }
    } while (continuationToken);
    return results;
  }

  /** @override */
  async *iterate(query: string): AsyncGenerator<InstanceType<T>, any, any> {
    const parsed = WebdaQL.parse(query);
    WebdaQL.assertFilterQuery(parsed);
    parsed.limit ??= 100;
    do {
      const res = await this.query(parsed);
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
export default class FireStore<K extends FireStoreParameters = FireStoreParameters>
  extends Store<K>
  implements MigratableStore
{
  /**
   * Firestore
   */
  firestore!: Firestore;

  /**
   * Create the Firestore client
   * @override
   */
  resolve(): this {
    this.firestore ??= new Firestore({ ignoreUndefinedProperties: true });
    return super.resolve();
  }

  /**
   * Terminate the Firestore client
   * @override
   */
  async stop(): Promise<void> {
    const client = this.firestore;
    this.firestore = undefined as any;
    await client?.terminate().catch(() => {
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
    inner.isShared = () => this.getCollectionModels(inner.getCollection()).length > 1;
    // Wrap in EventRepository so typed CRUD events fire; consumers reach them
    // via useRepository(model).on(...).
    return new EventRepository<T>(model, meta.PrimaryKey, inner, meta.PrimaryKeySeparator).setTableRoot(
      this.getCollectionRoot(this.resolveCollection(model))
    ) as unknown as Repository<T>;
  }

  /**
   * Model owning the documents of a collection without `__type`, as the versions before stamping wrote them
   * @param collection - the collection
   * @returns the first model of the store kept in the collection, undefined when the store lists none
   */
  protected getCollectionRoot(collection: string): ModelClass | undefined {
    return this._models.find(model => this.resolveCollection(model) === collection);
  }

  /**
   * Models kept in a collection, subclasses and models falling back to the store included: the versions before `__type` wrote the documents of
   * all of them the same way
   * @param collection - the collection
   * @returns the models
   */
  protected getCollectionModels(collection: string): ModelClass[] {
    return this.getServedModels().filter(model => this.resolveCollection(model) === collection);
  }

  /**
   * The collections of the models of the store
   * @override
   */
  getRawTables(): RawTable[] {
    const names = new Set(this.getRepositories().map(repository => repository.getCollection()));
    if (!names.size && this.parameters.collection) {
      names.add(this.parameters.collection);
    }
    return [...names].map(name => ({
      name,
      root: this.getCollectionRoot(name),
      models: this.getCollectionModels(name)
    }));
  }

  /**
   * Refuse a table that is not a collection of this store
   * @param table - the requested table
   */
  protected checkCollection(table: string): void {
    if (!this.getRawTables().some(({ name }) => name === table)) {
      throw new Error(`Unknown table ${table} in store ${this.getName()}`);
    }
  }

  /**
   * Documents ordered by id, the token is the last id of the page
   * @override
   */
  async rawPages(table: string, batchSize: number, token?: string): Promise<RawPage> {
    this.checkCollection(table);
    const query = this.firestore.collection(table).orderBy(FieldPath.documentId());
    const { docs } = await (token === undefined ? query : query.startAfter(token)).limit(batchSize + 1).get();
    const rows = docs.slice(0, batchSize).map(doc => ({ table, key: doc.id, data: doc.data() }));
    return {
      rows,
      continuationToken: docs.length > batchSize ? rows[rows.length - 1].key : undefined
    };
  }

  /**
   * Set top-level fields of the document in one update, no read
   * @override
   */
  async rawPatch(table: string, key: string, patch: RawPatch): Promise<void> {
    this.checkCollection(table);
    const fields = Object.entries(patch).flatMap(([field, value]) => [new FieldPath(field), value]);
    try {
      await (this.firestore.collection(table).doc(key) as any).update(...fields);
    } catch (err: any) {
      if (err?.code === NOT_FOUND) {
        throw new RawRowNotFound(key);
      }
      throw err;
    }
  }

  /**
   * Stamp the type of the documents written before `__type`, and rewrite the Webda 3 types to their Webda 4
   * identifiers. The untyped documents of a collection shared by several models are reported, unless their model is
   * named.
   * @param dryRun - only count the documents to migrate, write nothing
   * @param batch - documents per page
   * @param allowUnknown - exit with 0 even when documents keep an unknown or ambiguous type
   * @param untypedModel - model of the untyped documents of the shared collections
   * @param confirmUntyped - write this model on the documents it recognizes, only print them otherwise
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
    /** @description Model of the documents without type, in a collection shared by several models: only print what it would do */
    untypedModel?: string,
    /** @description Write the model given by --untyped-model on the documents it recognizes */
    confirmUntyped: boolean = false
  ): Promise<number> {
    return this.migrateCommand(dryRun, batch, allowUnknown, untypedModel, confirmUntyped);
  }

  /**
   * Return the underlying FireStoreRepository for each model this store manages
   * @returns the per-model FireStoreRepository instances
   */
  getRepositories(): FireStoreRepository<any>[] {
    return this.getServedModels().map(model => {
      const repo: any = this.getRepository(model);
      return (repo.repository ?? repo) as FireStoreRepository<any>;
    });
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
