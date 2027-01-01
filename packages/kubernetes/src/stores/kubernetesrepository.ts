import {
  AlreadyExistsError,
  applyPath,
  copyClientInput,
  InvalidKeyError,
  isUnsafeKey,
  keyOrderPaging,
  MemoryRepository,
  ModelNotFoundError,
  retryOnConflict,
  runWithScanBudget,
  StoreNotFoundError,
  scanBudget,
  ScanLimitError,
  splitPatch,
  UpdateConditionFailError,
  withStoredAttributes,
  withStoredForm,
  assignAll
} from "@webda/core";
import type { ConflictRetryOptions, ModelClass } from "@webda/core";
import * as WebdaQL from "@webda/ql";
import { useLog } from "@webda/workout";
import { isResourceName } from "../crd/naming.js";
import { CustomResource, CustomResources, isApiStatus } from "./resources.js";

/** Label holding the model of a resource, its identifier with `/` replaced by `.` */
export const TYPE_LABEL = "webda.io/model";
/** Annotation holding the exact model identifier of a resource */
export const TYPE_ANNOTATION = "webda.io/model";
/**
 * Status field holding the model a resource was created with, written by the operator: unlike the annotation, whoever
 * can only write the resource cannot change it
 */
export const TYPE_STATUS = "webdaModel";

/** Condition naming the server fields that the operator copied from the spec to the status */
export const COPIED_CONDITION = "FieldsCopied";

/** Fields of a stored row the spec cannot set: its model, and the envelope choosing a serializer */
const RESERVED_FIELDS = ["__type", "$serializer"];

/** Label value: at most 63 characters, alphanumeric at both ends, `-`, `_` or `.` inside */
const LABEL_VALUE = /^(([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9])?$/;

/**
 * How a model is mapped to its custom resources
 */
export interface KubernetesRepositoryOptions {
  /**
   * Fields stored in `status`, written through the status subresource
   */
  statusFields?: string[];
  /**
   * Fields only the application writes (`@readOnly`, `@serverOnly`, behaviors...): stored in `status` too, and never
   * read from `spec`, which belongs to whoever can write the resource
   */
  serverFields?: string[];
  /**
   * Read the server fields missing in `status` from `spec`, where earlier versions wrote them
   * @default false
   */
  serverFieldsFromSpec?: boolean;
  /**
   * Called when `spec` holds fields that are not read, once per generation of a resource
   */
  onIgnoredFields?: (name: string, fields: string[]) => void;
  /**
   * Fields mirrored as labels, so queries on them are filtered by the API server
   */
  labelFields?: string[];
  /**
   * Time a read-modify-write is sent again when the resource keeps changing meanwhile, in milliseconds
   * @default 30000
   */
  conflictTimeout?: number;
}

/** Resources asked for by a request of a list */
const LIST_PAGE = 500;

/** Resources whose ignored fields were reported, kept to report them once */
const MAX_REPORTED = 1000;

/**
 * Names chosen by the author of a resource as a short text, for a status or a log
 * @param names - the names
 * @returns the first ones, quoted
 */
export function describeNames(names: string[]): string {
  const listed = names.slice(0, 10).map(name => JSON.stringify(name.length > 63 ? `${name.slice(0, 60)}...` : name));
  return listed.join(", ") + (names.length > listed.length ? ` and ${names.length - listed.length} more` : "");
}

/**
 * Label value of a field value
 * @param value - the field value
 * @returns the label value, undefined when the value cannot be a label
 */
export function toLabelValue(value: unknown): string | undefined {
  if (!["string", "number", "boolean"].includes(typeof value)) return undefined;
  const label = String(value);
  return label.length <= 63 && LABEL_VALUE.test(label) ? label : undefined;
}

/**
 * Memory repository storing plain JSON rows, as the custom resources hold them
 */
class PlainMemoryRepository<T extends ModelClass> extends MemoryRepository<T> {
  /**
   * The object as a plain JSON row with its `__type`
   * @override
   */
  serialize(item: InstanceType<T>): string {
    const row = withStoredForm(() => JSON.parse(JSON.stringify(item)));
    delete row.__type;
    const type = this.declaredType(item);
    if (type) row.__type = type;
    return JSON.stringify(row);
  }

  /**
   * Patch without condition (checked by the Kubernetes repository), classes without `load` included
   * @override
   */
  async patch(primaryKey: any, data: any): Promise<void> {
    const item: any = this.getSync(primaryKey);
    const { attributes, paths } = splitPatch(data);
    if (typeof item.load === "function") item.load(withStoredAttributes(item, attributes));
    else assignAll(item, attributes);
    paths.forEach(([path, value]) => applyPath(item, path, value));
    this.storage.set(this.getPrimaryKey(primaryKey).toString(), this.serializeOver(item));
  }
}

/**
 * Repository storing a model as Kubernetes custom resources
 *
 * The primary key is the name of the resource, the stored fields the `spec`, the status fields the `status`. The
 * model identifier is in the `webda.io/model` annotation (and label): subclasses share the resources of their root
 * model. Resources without it (created with kubectl) belong to the root model.
 *
 * The `spec` is the input of whoever can write the resource: the fields only the application writes are stored in the
 * `status`, protected by the rights on the status subresource, and ignored in the `spec`.
 *
 * Writes are optimistic: a read-modify-write (update, patch, increments, collections...) replaces the resource with
 * the `resourceVersion` it read and is sent again on conflict, until it is written or `conflictTimeout` is over. Each of them runs the in-memory implementation of
 * {@link MemoryRepository} on the read object, so the semantics are the same as the memory store. Queries list the
 * resources (equality on label fields is filtered by the API server) and are evaluated in memory.
 */
export class KubernetesRepository<T extends ModelClass> extends MemoryRepository<T> {
  /**
   * Unrelated models have their own custom resources: a record of another one never holds the key of a framework record
   * @override
   */
  protected readonly secondKeys: boolean = false;

  /**
   * Status fields: the configured ones and the server fields
   */
  protected statusFields: string[];
  /** fields only the application writes */
  protected serverFields: string[];
  /** last generation of each resource whose ignored fields were reported */
  protected reported = new Map<string, number | undefined>();
  /**
   * Label fields
   */
  protected labelFields: string[];
  /**
   * How long a write is sent again on conflicts
   */
  protected conflictRetry: ConflictRetryOptions;

  /**
   * Create a new KubernetesRepository instance
   * @param model - the model class
   * @param pks - primary key fields
   * @param resources - the custom resources of the root model
   * @param options - fields mapping
   * @param separator - composite key separator
   */
  constructor(
    model: T,
    pks: string[],
    protected resources: CustomResources,
    protected options: KubernetesRepositoryOptions = {},
    separator?: string
  ) {
    super(model, pks, separator);
    // The key is the name of the resource
    this.serverFields = (options.serverFields ?? []).filter(field => !pks.includes(field));
    this.statusFields = [...new Set([...(options.statusFields ?? []), ...this.serverFields])];
    this.labelFields = options.labelFields ?? [];
    this.conflictRetry = options.conflictTimeout === undefined ? {} : { maxTime: options.conflictTimeout };
  }

  /**
   * A repository holding objects in memory, with this repository's model and table root
   * @param storage - the serialized objects by key
   * @returns the repository
   */
  protected scratch(storage: Map<string, string> = new Map()): MemoryRepository<T> {
    return new PlainMemoryRepository<T>(this.model, this.pks, this.separator, storage).setTableRoot(
      this.getTableRoot()
    );
  }

  /**
   * Name of the resource of a key
   * @param key - the primary key as a string
   * @returns the name
   * @throws InvalidKeyError when the key is not a valid resource name
   */
  protected toName(key: string): string {
    if (!isResourceName(key)) {
      throw new InvalidKeyError("a Kubernetes name is a lowercase DNS subdomain of at most 253 characters");
    }
    return key;
  }

  /**
   * Convert an object to its custom resource
   * @param item - the model instance
   * @param current - the resource it replaces, its metadata is kept
   * @returns the resource
   * @throws Error when the key or a label field value is not valid for Kubernetes
   */
  protected toResource(item: any, current?: CustomResource): CustomResource {
    const name = this.toName(this.getPrimaryKey(item).toString());
    const spec = withStoredForm(() => JSON.parse(JSON.stringify(item)));
    delete spec.__type;
    const declared = this.declaredType(item);
    const type = current ? this.writtenType(this.typeOf(current), declared) : declared;
    for (const field of this.pks) delete spec[field];
    // The status keys the model does not own (e.g. the operator's conditions) are kept
    const status: Record<string, any> = { ...current?.status };
    for (const field of this.statusFields) {
      delete status[field];
      if (spec[field] !== undefined) status[field] = spec[field];
      delete spec[field];
    }
    // Not read, but one can be the only copy of a value of an earlier version, or used by one still running
    const former = this.specOf(current);
    for (const field of this.serverFields) {
      if (field in former) spec[field] = former[field];
    }
    const labels: Record<string, string> = { ...current?.metadata.labels };
    const annotations: Record<string, string> = { ...current?.metadata.annotations };
    if (type) {
      labels[TYPE_LABEL] = type.replace(/\//g, ".");
      annotations[TYPE_ANNOTATION] = type;
    }
    for (const field of this.labelFields) {
      const value = spec[field] ?? status[field];
      if (value === undefined || value === null) {
        delete labels[field];
        continue;
      }
      const label = toLabelValue(value);
      if (label === undefined) {
        throw new Error(`Invalid value of the label field '${field}' of ${name}: a Kubernetes label value is expected`);
      }
      labels[field] = label;
    }
    return {
      apiVersion: this.resources.apiVersion,
      kind: this.resources.type.kind,
      metadata: { ...current?.metadata, name, labels, annotations },
      spec,
      ...(this.statusFields.length ? { status } : {})
    };
  }

  /**
   * Model identifier of a resource: the one the operator recorded, else the annotation
   * @param resource - the resource
   * @returns the identifier, undefined when the resource has none
   */
  protected typeOf(resource: CustomResource): string | undefined {
    return this.recordedType(resource) ?? resource.metadata.annotations?.[TYPE_ANNOTATION];
  }

  /**
   * Current identifier of the model a type names, among the ones sharing the resources
   * @param type - the type, undefined for a resource without annotation
   * @returns the identifier, the one of the root model without type, undefined for another model
   */
  canonicalType(type?: string): string | undefined {
    const root: any = this.getTableRoot() ?? this.model;
    const resolver = this.typeResolver();
    if (!resolver.belongsToModel(root, type, root)) return undefined;
    const clazz: any = type === undefined ? root : resolver.resolveStoredType(type);
    // A type naming an ancestor of the root belongs to the root
    return (clazz.prototype instanceof root ? clazz : root).Metadata.Identifier;
  }

  /**
   * Model identifier the operator recorded when it first saw a resource
   * @param resource - the resource
   * @returns the identifier, undefined when there is none or it is not a model of these resources any more
   */
  recordedType(resource: CustomResource): string | undefined {
    const recorded = resource.status?.[TYPE_STATUS];
    return typeof recorded === "string" ? this.canonicalType(recorded) : undefined;
  }

  /**
   * Whether a field is held out of the spec: in the name of the resource or in its status
   * @param field - the field
   * @returns true when it is
   */
  isManaged(field: string): boolean {
    return this.pks.includes(field) || this.statusFields.includes(field);
  }

  /**
   * Whether a field of the spec is read: neither a field of the status, nor the key, nor a name reserved to the storage
   * @param resource - the resource
   * @param field - the field
   * @returns true when it is
   */
  protected isInput(resource: CustomResource, field: string): boolean {
    return (
      !RESERVED_FIELDS.includes(field) &&
      !isUnsafeKey(field) &&
      (!this.isManaged(field) || this.isFormerServerField(resource, field))
    );
  }

  /**
   * Whether a field was written in the spec by an earlier version, and is still read from there
   * @param resource - the resource
   * @param field - the field
   * @returns true with `serverFieldsFromSpec`, for a server field the status does not have, until the operator records
   * the model of the resource
   */
  protected isFormerServerField(resource: CustomResource, field: string): boolean {
    return (
      !!this.options.serverFieldsFromSpec &&
      resource.status?.[TYPE_STATUS] === undefined &&
      this.formerFields(resource).includes(field)
    );
  }

  /**
   * Server fields that a resource has in its spec, where the earlier versions wrote them, and not in its status
   * @param resource - the resource
   * @returns the field names
   */
  formerFields(resource: CustomResource): string[] {
    const spec = this.specOf(resource);
    return this.serverFields.filter(field => field in spec && resource.status?.[field] === undefined);
  }

  /**
   * Copy the {@link formerFields} of a resource in its status
   * @param resource - the resource
   * @param conditions - its new conditions
   * @returns the resource as stored
   * @throws ApiException 409 when the resource changed since it was read
   * @throws Error when the definition of the resource does not keep the fields
   */
  async copyFormerFields(resource: CustomResource, conditions: any[]): Promise<CustomResource> {
    const spec = this.specOf(resource);
    const former = Object.fromEntries(this.formerFields(resource).map(field => [field, spec[field]]));
    return this.writeStatus(resource, { ...resource.status, ...former, conditions }, false);
  }

  /**
   * The spec of a resource
   * @param resource - the resource, undefined for a new one
   * @returns the spec, an empty object when it is not an object
   */
  protected specOf(resource?: CustomResource): Record<string, any> {
    const spec = resource?.spec;
    return spec !== null && typeof spec === "object" && !Array.isArray(spec) ? spec : {};
  }

  /**
   * Fields of the spec that are not read: the ones only the application writes, the status fields, a key that is not the
   * name of the resource and the names reserved to the storage. The server fields left by an
   * earlier version are not reported: the same value as in the status, or a resource whose fields were copied.
   * @param resource - the resource
   * @returns the field names
   */
  ignoredFields(resource: CustomResource): string[] {
    const spec = this.specOf(resource);
    const key = this.parseUID(resource.metadata.name, true) as Record<string, any>;
    const copied = resource.status?.conditions?.some?.((c: any) => c.type === COPIED_CONDITION);
    return Object.keys(spec).filter(
      field =>
        !this.isInput(resource, field) &&
        !(this.pks.includes(field) && String(spec[field]) === String(key[field])) &&
        !(
          this.serverFields.includes(field) &&
          (copied || JSON.stringify(spec[field]) === JSON.stringify(resource.status?.[field]))
        )
    );
  }

  /**
   * The object data the author of a resource gives: its spec without the {@link ignoredFields}
   * @param resource - the resource
   * @returns a copy of the data
   */
  toInput(resource: CustomResource): Record<string, any> {
    return copyClientInput(
      Object.fromEntries(Object.entries(this.specOf(resource)).filter(([field]) => this.isInput(resource, field)))
    );
  }

  /**
   * Report the ignored fields of a resource, once per generation
   * @param resource - the resource
   */
  protected reportIgnoredFields(resource: CustomResource): void {
    const { name, generation } = resource.metadata;
    if (!this.options.onIgnoredFields || (this.reported.has(name) && this.reported.get(name) === generation)) return;
    const fields = this.ignoredFields(resource);
    if (!fields.length) return;
    if (this.reported.size >= MAX_REPORTED) this.reported.clear();
    this.reported.set(name, generation);
    this.options.onIgnoredFields(name, fields);
  }

  /**
   * Whether a resource name is the string form of a primary key of the model
   * @param name - the resource name
   * @returns false when the name cannot be read as a key
   */
  protected isKey(name: string): boolean {
    try {
      this.parseUID(name);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The object data held by a custom resource: spec, status fields, key and model identifier
   * @param resource - the resource
   * @returns the plain row
   */
  toRow(resource: CustomResource): Record<string, any> {
    const type = this.typeOf(resource);
    const status = this.statusFields.filter(field => !this.isFormerServerField(resource, field));
    return {
      ...this.toInput(resource),
      ...Object.fromEntries(status.map(field => [field, resource.status?.[field]])),
      ...(this.parseUID(resource.metadata.name, true) as object),
      ...(type ? { __type: type } : {})
    };
  }

  /**
   * Convert a custom resource to the model instance
   * @param resource - the resource
   * @param type - the model identifier, the one of the resource by default
   * @returns the model instance
   */
  fromResource(resource: CustomResource, type: string | undefined = this.typeOf(resource)): InstanceType<T> {
    this.reportIgnoredFields(resource);
    return this.deserialize(JSON.stringify({ ...this.toRow(resource), ...(type ? { __type: type } : {}) }));
  }

  /**
   * Read the resource of a key
   * @param key - the primary key as a string
   * @returns the resource
   * @throws Error `Not found` when it does not exist, or holds an object of another model
   */
  protected async read(key: string): Promise<CustomResource> {
    let resource: CustomResource;
    try {
      resource = await this.resources.get(this.toName(key));
    } catch (err) {
      if (isApiStatus(err, 404)) throw new ModelNotFoundError(key);
      throw err;
    }
    if (!this.reachesRow(this.typeOf(resource))) throw new ModelNotFoundError(key);
    return resource;
  }

  /**
   * Write an object over the resource it was read from: spec, labels and annotations with the read resourceVersion,
   * then the status
   *
   * After the spec, the status is written with the latest resourceVersion: a concurrent change of the same status field
   * is overwritten. Without a spec change, it is written with the read one. When the status cannot be written, the spec
   * is put back.
   * @param current - the resource read
   * @param item - the new object
   * @throws ApiException 409 when the resource changed since it was read
   */
  protected async write(current: CustomResource, item: any): Promise<void> {
    const resource = this.toResource(item, current);
    const { status, ...main } = resource;
    let written = current;
    if (
      JSON.stringify([main.spec, main.metadata.labels, main.metadata.annotations]) !==
      JSON.stringify([current.spec, current.metadata.labels, current.metadata.annotations])
    ) {
      written = await this.resources.replace({ ...main, status: current.status });
    }
    if (!this.statusFields.length || JSON.stringify(status) === JSON.stringify(current.status ?? {})) return;
    try {
      await this.writeStatus(written, status, written !== current);
    } catch (err) {
      if (written !== current) await this.restore(current, written).catch(() => {});
      throw err;
    }
  }

  /**
   * Put back a resource whose status could not be written, unless somebody changed it since
   * @param previous - the resource before the write
   * @param written - the resource as written
   */
  protected async restore(previous: CustomResource, written: CustomResource): Promise<void> {
    const latest = await this.resources.get(previous.metadata.name);
    if (JSON.stringify(latest.spec) !== JSON.stringify(written.spec)) return;
    const { resourceVersion } = latest.metadata;
    await this.resources.replace({ ...previous, metadata: { ...previous.metadata, resourceVersion } });
  }

  /**
   * Write the status fields of a resource, over the ones another writer changed meanwhile
   * @param written - the resource
   * @param status - its new status
   * @param again - whether the write is sent again, over the resource as it is then, when it changed meanwhile
   * @returns the resource as stored
   * @throws Error when the definition of the resource does not keep the fields
   */
  protected async writeStatus(
    written: CustomResource,
    status: Record<string, any>,
    again: boolean
  ): Promise<CustomResource> {
    const outdated = () =>
      new Error(
        `The CustomResourceDefinition ${this.resources.type.plural}.${this.resources.type.group} does not keep the status ` +
          "fields of the model: apply the one of `webda kubernetes crd export`"
      );
    const before = written.status ?? {};
    const changed = [...new Set([...Object.keys(before), ...Object.keys(status)])].filter(
      field => JSON.stringify(before[field]) !== JSON.stringify(status[field])
    );
    let conflicted = false;
    const send = async () => {
      if (conflicted) written = await this.resources.get(written.metadata.name);
      let stored: CustomResource;
      try {
        // An undefined field is not sent: it is removed
        const fields = Object.fromEntries(changed.map(field => [field, status[field]]));
        stored = await this.resources.replaceStatus({ ...written, status: { ...written.status, ...fields } });
      } catch (err) {
        if (isApiStatus(err, 404) && (await this.exists(written.metadata.name))) throw outdated();
        conflicted = true;
        throw err;
      }
      if (changed.some(field => status[field] !== undefined && stored.status?.[field] === undefined)) throw outdated();
      return stored;
    };
    return again ? this.onConflict(send) : send();
  }

  /**
   * Run a write made of a read and of a replacement under the `resourceVersion` that was read, again while the API
   * answers that the resource changed in between
   * @param write - the read and the write
   * @returns the result of the write
   * @throws ApiException 409 when the resource still changes after `conflictTimeout`
   */
  protected onConflict<R>(write: () => Promise<R>): Promise<R> {
    return retryOnConflict(write, err => isApiStatus(err, 409), this.conflictRetry);
  }

  /**
   * Name of the stored objects, used in errors
   * @returns the model identifier, else the resources plural
   */
  protected getCollectionName(): string {
    return (this.model as any).Metadata?.Identifier ?? this.resources.type.plural;
  }

  /**
   * Read, check, change and write an object, again on conflict
   *
   * The change runs on an in-memory repository holding the object read, so the memory store semantics apply.
   * @param primaryKey - the key
   * @param change - the change, on the in-memory repository
   * @param options - conditions and errors
   * @param options.conditionField - field of the condition on the object
   * @param options.condition - expected value of the field
   * @param options.itemConditionField - field of the condition on a collection item, for its error
   * @param options.itemCondition - expected value of the item field, for its error
   * @param options.missing - error of a missing object: `condition` for an UpdateConditionFailError, `store` for a
   * StoreNotFoundError
   * @returns the result of the change
   * @throws UpdateConditionFailError when a condition fails
   */
  protected async mutate<R>(
    primaryKey: any,
    change: (memory: MemoryRepository<T>, key: string) => Promise<R>,
    options: {
      conditionField?: any;
      condition?: any;
      itemConditionField?: any;
      itemCondition?: any;
      missing: "condition" | "store";
    }
  ): Promise<R> {
    const key = this.getPrimaryKey(primaryKey).toString();
    const { conditionField, condition, itemConditionField, itemCondition, missing } = options;
    const gone = () =>
      missing === "store"
        ? new StoreNotFoundError(key, this.getCollectionName())
        : new UpdateConditionFailError(key, conditionField ?? itemConditionField, condition ?? itemCondition);
    return this.onConflict(async () => {
      let current: CustomResource;
      try {
        current = await this.read(key);
      } catch (err) {
        if (!(err instanceof ModelNotFoundError)) throw err;
        throw gone();
      }
      const item = this.fromResource(current);
      if (conditionField && !this.matchesCondition(item, conditionField, condition)) {
        throw new UpdateConditionFailError(key, conditionField, condition);
      }
      const storage = new Map<string, string>();
      const memory = this.scratch(storage);
      storage.set(key, memory.serialize(item));
      const result = await change(memory, key);
      try {
        await this.write(current, memory.deserialize(storage.get(key)!));
        return result;
      } catch (err) {
        // Deleted since it was read
        if (isApiStatus(err, 404)) throw gone();
        throw err;
      }
    });
  }

  /** @override */
  async get(primaryKey: any): Promise<any> {
    return this.fromResource(await this.read(this.getPrimaryKey(primaryKey).toString()));
  }

  /**
   * A resource name holds the canonical form only
   * @override
   */
  protected readonly formerKeys: boolean = false;

  /** @override */
  async storedTypeAt(primaryKey: any): Promise<string | null | undefined> {
    try {
      return this.typeOf(await this.resources.get(this.toName(this.getPrimaryKey(primaryKey).toString()))) ?? null;
    } catch (err) {
      if (isApiStatus(err, 404)) return undefined;
      throw err;
    }
  }

  /** @override */
  async exists(primaryKey: any): Promise<boolean> {
    try {
      await this.read(this.getPrimaryKey(primaryKey).toString());
      return true;
    } catch (err) {
      if (err instanceof ModelNotFoundError) return false;
      throw err;
    }
  }

  /** @override */
  async create(data: any, save: boolean = true): Promise<any> {
    const item = this.buildItem(data);
    const key = this.getPrimaryKey(item).toString();
    const { status, ...resource } = this.toResource(item);
    if (save === false) return item;
    let created: CustomResource;
    try {
      created = await this.resources.create(resource);
    } catch (err) {
      if (isApiStatus(err, 409)) throw new AlreadyExistsError(key);
      throw err;
    }
    if (status && Object.keys(status).length) {
      try {
        await this.writeStatus(created, status, true);
      } catch (err) {
        // Not left without the fields only the application writes, like its owner
        await this.resources.delete(created.metadata.name).catch(() => {});
        throw err;
      }
    }
    return item;
  }

  /** @override */
  async update(data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.mutate(data, memory => memory.update(data as any), {
      conditionField,
      condition,
      missing: conditionField ? "condition" : "store"
    });
  }

  /** @override */
  async patch(primaryKey: any, data: any, conditionField?: any, condition?: any): Promise<void> {
    await this.mutate(primaryKey, (memory, key) => memory.patch(key as any, data), {
      conditionField,
      condition,
      missing: conditionField ? "condition" : "store"
    });
  }

  /**
   * Compared again after a conflict: the resource version makes the write atomic
   * @override
   */
  async compareAndSet(
    primaryKey: any,
    path: (string | number)[],
    expected: string,
    value: string
  ): Promise<boolean | undefined> {
    if (this.statusFields.includes(String(path[0]))) {
      // The status is written over a concurrent change, see write
      return undefined;
    }
    const key = this.getPrimaryKey(primaryKey).toString();
    return this.onConflict(async () => {
      let current: CustomResource;
      try {
        current = await this.read(key);
      } catch (err) {
        if (err instanceof ModelNotFoundError) return false;
        throw err;
      }
      const storage = new Map<string, string>();
      const memory = this.scratch(storage);
      storage.set(key, memory.serialize(this.fromResource(current)));
      if (!(await memory.compareAndSet(key as any, path, expected, value))) {
        return false;
      }
      await this.write(current, memory.deserialize(storage.get(key)!));
      return true;
    });
  }

  /** @override */
  async incrementAttributes(primaryKey: any, info: any, conditionField?: any, condition?: any): Promise<any> {
    return this.mutate(primaryKey, (memory, key) => memory.incrementAttributes(key as any, info), {
      conditionField,
      condition,
      missing: conditionField ? "condition" : "store"
    });
  }

  /** @override */
  async removeAttribute(primaryKey: any, attribute: any, conditionField?: any, condition?: any): Promise<void> {
    await this.mutate(primaryKey, (memory, key) => memory.removeAttribute(key as any, attribute), {
      conditionField,
      condition,
      missing: conditionField ? "condition" : "store"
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
    await this.mutate(
      primaryKey,
      (memory, key) =>
        memory.upsertItemToCollection(key as any, collection, item, index, itemWriteConditionField, itemWriteCondition),
      {
        itemConditionField: itemWriteConditionField,
        itemCondition: itemWriteCondition,
        missing: this.hasItemCondition(itemWriteConditionField, itemWriteCondition) ? "condition" : "store"
      }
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
    await this.mutate(
      primaryKey,
      (memory, key) =>
        memory.deleteItemFromCollection(key as any, collection, index, itemWriteConditionField, itemWriteCondition),
      {
        itemConditionField: itemWriteConditionField,
        itemCondition: itemWriteCondition,
        missing: this.hasItemCondition(itemWriteConditionField, itemWriteCondition) ? "condition" : "store"
      }
    );
  }

  /** @override */
  async delete(primaryKey: any, conditionField?: any, condition?: any): Promise<void> {
    const key = this.getPrimaryKey(primaryKey).toString();
    const name = this.toName(key);
    await this.onConflict(async () => {
      let current: CustomResource;
      try {
        current = await this.read(key);
      } catch (err) {
        if (!(err instanceof ModelNotFoundError)) throw err;
        if (conditionField) throw new UpdateConditionFailError(key, conditionField, condition);
        return;
      }
      if (conditionField && !this.matchesCondition(this.fromResource(current), conditionField, condition)) {
        throw new UpdateConditionFailError(key, conditionField, condition);
      }
      try {
        await this.resources.delete(name, current.metadata.resourceVersion);
      } catch (err) {
        if (!isApiStatus(err, 404)) throw err;
        if (conditionField) throw new UpdateConditionFailError(key, conditionField, condition);
      }
    });
  }

  /**
   * Label selector equivalent to the conditions of a filter on label fields: `=` and `IN` at the top level
   *
   * It only narrows the listed resources, the whole filter is still evaluated.
   * @param filter - the query filter
   * @returns the selector, undefined when nothing can be filtered by the API server
   */
  protected labelSelector(filter: WebdaQL.Expression): string | undefined {
    const conditions = filter instanceof WebdaQL.AndExpression ? filter.children : [filter];
    const requirements: string[] = [];
    for (const condition of conditions) {
      if (!(condition instanceof WebdaQL.ComparisonExpression) || condition.attribute.length !== 1) continue;
      const field = condition.attribute[0];
      if (!this.labelFields.includes(field)) continue;
      if (condition.operator === "=") {
        const label = toLabelValue(condition.value);
        if (label !== undefined) requirements.push(`${field}=${label}`);
      } else if (condition.operator === "IN" && Array.isArray(condition.value)) {
        const labels = condition.value.map(toLabelValue);
        if (labels.every(l => l !== undefined)) requirements.push(`${field} in (${labels.join(",")})`);
      }
    }
    return requirements.length ? requirements.join(",") : undefined;
  }

  /**
   * Every page of a query lists the resources of the model that its label selector keeps, then evaluates them here.
   *
   * For the query of a client, the resources listed are taken from its `scanBudget()`, which the pages of that query
   * share, and they are listed once for its successive pages. A list stops at what is left of the budget,
   * or after its time: the query is then refused, as a list has no place to continue from. What is listed is evaluated
   * without taking more from the budget.
   * @override
   */
  async query(query: any, params?: WebdaQL.QueryParameters): Promise<{ results: any[]; continuationToken?: string }> {
    const parsed =
      typeof query === "string"
        ? WebdaQL.parse(params !== undefined ? WebdaQL.bind(query, params) : query)
        : WebdaQL.normalizeQuery(query);
    WebdaQL.assertFilterQuery(parsed);
    // Filled by key below: a page continues after the last key of the one before
    const storage: Map<string, string> = Object.assign(new Map<string, string>(), keyOrderPaging);
    const memory = this.scratch(storage);
    const budget = scanBudget();
    const selector = this.labelSelector(parsed.filter);
    const list = async () => {
      if (!budget) return this.resources.listAll(selector);
      const { maxItems, maxTime } = budget.limits;
      const used = budget.used;
      // No request asks for more than what is left when it is sent, and the first one reads something
      const pageSize = (read: number) => Math.min(LIST_PAGE, Math.max(1, maxItems - used - read));
      const listed = await this.resources.listAll(selector, pageSize, read => {
        if (used + read >= maxItems || budget.remainingTime <= 0) {
          throw new ScanLimitError(`More than ${maxItems} resources, or ${maxTime} ms, to list`);
        }
      });
      budget.take(listed.length);
      return listed;
    };
    const resources = await (budget ? budget.once(this, `list ${selector ?? ""}`, list) : list());
    const rows = new Map<string, string>();
    for (const resource of resources) {
      // Resources of another branch of the root model's hierarchy
      if (!this.belongsToModel(this.typeOf(resource))) continue;
      // A resource whose name is not a key of the model (created outside the store) is left out, not fatal
      if (!this.isKey(resource.metadata.name)) {
        useLog("WARN", `Ignoring resource '${resource.metadata.name}': its name is not a key of the model`);
        continue;
      }
      const item = this.fromResource(resource);
      rows.set(this.getPrimaryKey(item).toString(), memory.serialize(item));
    }
    [...rows.keys()].sort().forEach(key => storage.set(key, rows.get(key)!));
    return budget
      ? runWithScanBudget(undefined as any, () => memory.query(query, params))
      : memory.query(query, params);
  }

  /**
   * Delete the matching objects one by one: no native bulk delete
   * @override
   */
  async deleteMany(statement: any, params?: WebdaQL.QueryParameters): Promise<number> {
    return this.deleteManyByKey(statement, params);
  }

  /**
   * Update the matching objects one by one: no native bulk update
   * @override
   */
  async updateMany(statement: any, params?: WebdaQL.QueryParameters): Promise<number> {
    return this.updateManyByKey(statement, params);
  }
}
