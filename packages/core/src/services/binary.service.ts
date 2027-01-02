import * as crypto from "crypto";
import * as fs from "fs";
import { Readable } from "stream";
import * as WebdaError from "../errors/errors.js";
import { Service } from "./service.js";
import { NotEnumerable, streamToBuffer } from "@webda/utils";
import { useCore, useModelMetadata } from "../core/hooks.js";
import { useApplication, useModel, useModelId } from "../application/hooks.js";
import { Counter } from "../metrics/metrics.js";
import { IOperationContext } from "../contexts/icontext.js";
import { WebContext } from "../contexts/webcontext.js";
import { IStore } from "../core/icore.js";
import { type Model, type Storable, useRepository } from "@webda/models";
import {
  announcedMediaType,
  BinaryEvents,
  BinaryFileInfo,
  BinaryMetadata,
  BinaryParameters,
  CoreModelWithBinary,
  normalizeHash,
  safeMediaType
} from "./binary/helpers.js";
import { BinaryFile, BinaryMap, MemoryBinaryFile } from "./binary/files.js";
import { BinariesImpl, Binary } from "./binary/behaviors.js";

export * from "./binary/helpers.js";
export * from "./binary/files.js";
export * from "./binary/behaviors.js";

/**
 * This is an abstract service to represent a storage of files
 * The binary allow you to expose this service as HTTP
 *
 * It supports two modes:
 *  - attached to a CoreModel (attach, detach, reattach)
 *  - pure storage with no managed id (read, write, delete)
 *
 * As we have deduplication builtin you can get some stats
 * - getUsageCount(hash)
 * - getUsageCountForRaw()
 * - getUsageCountForMap()
 *
 * The Binary storage should store only once a binary and reference every object that are used by this binary, so it can be cleaned.
 *
 *
 * @see FileBinary
 * @see S3Binary
 *
 * @exports
 * @abstract
 * @WebdaModda Binary
 */
export abstract class BinaryService<
  T extends BinaryParameters = BinaryParameters,
  E extends BinaryEvents = BinaryEvents
> extends Service<T, E> {
  /**
   * Metrics
   */
  declare metrics: {
    upload: Counter;
    download: Counter;
    delete: Counter;
    metadataUpdate: Counter;
  };

  /**
   * @override
   */
  initMetrics(): void {
    super.initMetrics();
    this.metrics.upload = this.getMetric(Counter, {
      name: "binary_upload",
      help: "Number of binary upload"
    });
    this.metrics.delete = this.getMetric(Counter, {
      name: "binary_delete",
      help: "Number of binary deleted"
    });
    this.metrics.download = this.getMetric(Counter, {
      name: "binary_download",
      help: "Number of binary upload"
    });
    this.metrics.metadataUpdate = this.getMetric(Counter, {
      name: "binary_metadata_update",
      help: "Number of binary metadata updated"
    });
  }

  /**
   * Get a UrlFromObject
   *
   * @param binaryMap - the binary map definition
   * @param _context - the execution context
   * @param _expires - the expiration time
   * @returns the result
   */
  async getRedirectUrlFromObject(
    binaryMap: BinaryMap,
    _context: IOperationContext,
    _expires: number = 30
  ): Promise<null | string> {
    return null;
  }

  /**
   * Define if binary is managed by the store
   * @param modelName - the model name
   * @param attribute - the attribute name
   * @returns -1 if not managed, 0 if managed but by default, 1 if managed and in the map, 2 if explicit with attribute and model
   */
  handleBinary(modelName: string, attribute: string): -1 | 0 | 1 | 2 {
    let key = Object.keys(this.parameters.models).find(k => k === modelName);
    if (key) {
      // Explicit model
      const attributes = this.parameters.models[key];
      if (attributes.includes(attribute)) {
        return 2;
      } else if (attributes.includes("*")) {
        return 1;
      }
    }
    // Default to all model - 593-594,598-599
    key = Object.keys(this.parameters.models).find(k => k === "*");
    if (!key) {
      return -1;
    }
    const attributes = this.parameters.models[key];
    if (attributes.includes(attribute)) {
      return 1;
    }
    if (attributes.includes("*")) {
      return 0;
    }
    return -1;
  }

  /**
   * When you store a binary to be able to retrieve it you need to store the information into another object
   *
   * If you have a User object define like this : User = {'name': 'Remi', 'uuid': 'Loopingz'}
   * You will call the `store(userStore, 'Loopingz', 'images', filedata, {'type':'profile'})`
   * After a successful call the object will look like
   * ```
   * User = {
   *  'name': 'Remi',
   *  'uuid': 'Loopingz',
   *  'images': [
   *    {'type':'profile','hash':'a12545...','size':1245,'mime':'application/octet'}
   *   ]
   * }
   * ```
   *
   *
   * @param {CoreModel} object The object uuid to get from the store
   * @param {String} property The object property to add the file to
   * @param {Object} file The file by itself
   * @param {Object} metadata to add to the binary object
   * @emits 'binaryCreate'
   */

  abstract store(object: Storable, property: string, file: BinaryFile, metadata?: BinaryMetadata): Promise<void>;

  /**
   * The store can retrieve how many time a binary has been used
   */
  abstract getUsageCount(hash: string): Promise<number>;

  /**
   * Delete a binary
   *
   * @param {CoreModel} object The object uuid to get from the store
   * @param {String} property The object property to add the file to
   * @param {Number} index The index of the file to change in the property
   * @emits 'binaryDelete'
   */
  abstract delete(object: Storable, property: string, index?: number): Promise<void>;

  /**
   * Get a binary
   *
   * @param {Object} info The reference stored in your target object
   * @emits 'binaryGet'
   * @returns the result
   */
  async get(info: BinaryMap): Promise<Readable> {
    await this.emit("Binary.Get", {
      object: info,
      service: this
    });
    this.metrics.download.inc();
    return this._get(info);
  }

  /**
   * Download a binary to a file
   *
   * @param {Object} info The reference stored in your target object
   * @param {String} filepath to save the binary to
   * @param filename - the filename
   */
  async downloadTo(info: BinaryMap, filename: string): Promise<void> {
    await this.emit("Binary.Get", {
      object: info,
      service: this
    });
    this.metrics.download.inc();
    const readStream: any = await this._get(info);
    const writeStream = fs.createWriteStream(filename);
    return new Promise<void>((resolve, reject) => {
      writeStream.on("finish", () => {
        return resolve();
      });
      writeStream.on("error", src => {
        try {
          fs.unlinkSync(filename);
          /* v8 ignore start */
        } catch (err) {
          this.log("ERROR", err);
        }
        /* v8 ignore stop */
        return reject(src);
      });
      readStream.pipe(writeStream);
    });
  }

  abstract _get(info: BinaryMap): Promise<Readable>;

  /**
   * Read a stream to a buffer
   *
   * @param stream - the stream
   * @returns the result
   */
  static streamToBuffer(stream: Readable): Promise<Buffer> {
    // codesnippet from https://stackoverflow.com/questions/14269233/node-js-how-to-read-a-stream-into-a-buffer
    return streamToBuffer(stream);
  }

  /**
   * Binaries of a deleted object, kept between the `Delete` (before) and `Deleted` (after) events of its repository
   */
  @NotEnumerable
  protected pendingDeletes: Map<
    string,
    { uuid: string; model: string; infos: { info: BinaryMap; attribute: string }[] }
  > = new Map();

  /**
   * Identifiers of the models whose deletion is already followed, so a second `init()` does not cascade twice
   */
  @NotEnumerable
  protected hookedModels: Set<string> = new Set();

  /**
   * Listen to the deletion of every model owning a binary attribute that this service stores
   *
   * Exactly one service owns an attribute: the one `getBinaryStore` resolves, so several binary services never
   * cascade the same attribute twice.
   * @returns this
   */
  async init(): Promise<this> {
    await super.init();
    let models: any[];
    try {
      models = Object.values(useApplication().getModels());
    } catch {
      // Standalone service, outside of an application: no model to follow
      return this;
    }
    for (const model of models) {
      const behaviors: Array<{ attribute: string }> = (<any>model)?.Metadata?.Relations?.behaviors ?? [];
      const attributes = behaviors.map(b => b.attribute).filter(attribute => this.ownsAttribute(model, attribute));
      const identifier = model?.Metadata?.Identifier;
      if (attributes.length && !this.hookedModels.has(identifier)) {
        try {
          this.hookDelete(<any>model, attributes);
          // Only once hooked, so a failed hook is retried by a later init()
          this.hookedModels.add(identifier);
        } catch (err) {
          this.log("WARN", `Cannot cascade the deletion of ${model.Metadata.Identifier} binaries`, err);
        }
      }
    }
    return this;
  }

  /**
   * Whether this service is the one storing the binaries of a model attribute
   * @param model - the model class
   * @param attribute - the attribute name
   * @returns true if owned
   */
  protected ownsAttribute(model: any, attribute: string): boolean {
    const identifier = model?.Metadata?.Identifier;
    if (!identifier || this.handleBinary(identifier, attribute) === -1) {
      return false;
    }
    try {
      return useCore().getBinaryStore(identifier, attribute) === this;
    } catch {
      // No service resolves it (this one is not registered): nothing to cascade
      return false;
    }
  }

  /**
   * Get the event emitting repository of a model
   * @param model - the model class
   * @returns the repository
   */
  protected getRepository(model: any): any {
    return useRepository(model);
  }

  /**
   * Cascade the deletion of a model to its binaries
   *
   * `Delete` runs before the repository deletion: the object is loaded and its binaries are kept aside. `Deleted`
   * only fires once the deletion succeeded, so a failed delete leaves the binaries untouched.
   * @param model - the model class
   * @param attributes - the candidate behavior attributes
   */
  protected hookDelete(model: any, attributes: string[]): void {
    const repo: any = this.getRepository(model);
    const key = (id: unknown) => `${model.Metadata.Identifier}#${JSON.stringify(id)}`;
    repo.on("Delete", async ({ object_id }: { object_id: unknown }) => {
      this.pendingDeletes.delete(key(object_id));
      let object: any;
      try {
        object = await repo.get(object_id);
      } catch (err) {
        // Repositories signal a miss with untyped errors: ask them whether the object exists instead
        let exists = true;
        try {
          exists = await repo.exists(object_id);
        } catch {
          // Undecidable: treated as existing so the failure is reported
        }
        if (exists) {
          this.log("WARN", `Cannot load ${key(object_id)} before its deletion: its binaries will be kept`, err);
        }
        return;
      }
      // Each binary keeps its attribute: the cascade removes the exact usage marker of (model, attribute, uuid)
      const infos: { info: BinaryMap; attribute: string }[] = [];
      for (const attribute of attributes) {
        const value = object?.[attribute];
        if (value instanceof BinariesImpl || this.isCollection(object, attribute)) {
          infos.push(...(Array.from(value ?? []) as BinaryMap[]).map(info => ({ info, attribute })));
        } else if (value instanceof Binary && value.hash) {
          infos.push({ info: value as unknown as BinaryMap, attribute });
        }
      }
      if (infos.length) {
        // The usage markers are named after the object model id and `getUUID()`, as written on upload
        let modelId: string | undefined;
        try {
          modelId = useModelId(object.constructor);
        } catch {
          // No application model registry: the hooked model's identifier
        }
        this.pendingDeletes.set(key(object_id), {
          uuid: object.getUUID?.() ?? String(object_id),
          model: modelId ?? model.Metadata.Identifier,
          infos
        });
      }
    });
    repo.on("Deleted", async ({ object_id }: { object_id: unknown }) => {
      const pending = this.pendingDeletes.get(key(object_id));
      this.pendingDeletes.delete(key(object_id));
      // The object is gone: a failing cascade must neither reject the delete nor stop the other binaries
      if (pending) {
        for (const { info, attribute } of pending.infos) {
          try {
            await this.cascadeDelete(info, pending.uuid, attribute, pending.model);
          } catch (err) {
            this.log("WARN", `Cannot delete binary ${info.hash} of ${key(object_id)}`, err);
          }
        }
      }
    });
  }

  /**
   * Check if a map is defined
   *
   * @param name - the name to use
   * @param property - the property name
   * @param object - the target object
   */
  protected checkMap(object: Model, property: string) {
    const { Identifier } = useModelMetadata(object);
    if (this.handleBinary(Identifier, property) !== -1) {
      return;
    }
    throw new Error("Unknown mapping");
  }

  /**
   * Maximum number of binaries a collection attribute holds
   *
   * @param object - the target object
   * @param property - the property name
   * @returns the `@maxItems` the model declares on the attribute, the `maxBinaries` of the service otherwise
   */
  getMaxBinaries(object: CoreModelWithBinary, property: string): number {
    const declared = (<any>object)?.constructor?.Metadata?.Schemas?.Stored?.properties?.[property]?.maxItems;
    return typeof declared === "number" ? declared : this.parameters.maxBinaries;
  }

  /**
   * Refuse a new binary in a collection attribute that is full
   *
   * @param object - the target object
   * @param property - the property name
   * @param count - number of binaries the attribute holds
   * @throws WebdaError.BadRequest when the attribute already holds its maximum
   */
  checkBinariesCount(object: CoreModelWithBinary, property: string, count: number): void {
    const max = this.getMaxBinaries(object, property);
    if (count >= max) {
      throw new WebdaError.BadRequest(`Too many binaries: '${property}' holds at most ${max}`);
    }
  }

  /**
   * Whether the binary attribute is a collection (`BinariesImpl` or a subclass) rather than a single `Binary`
   *
   * Models are hydrated by the compiled `__hydrateBehaviors` (store deserialization, `load`, `patch`), which always
   * instantiates the behavior class, even for an unset attribute: `instanceof BinariesImpl` therefore covers
   * subclasses. The relation id comparison is the fallback for objects that were never hydrated.
   *
   * @param object - the target object
   * @param property - the property name
   * @returns true if the attribute holds several binaries
   */
  protected isCollection(object: CoreModelWithBinary, property: string): boolean {
    if (object?.[property] instanceof BinariesImpl) {
      return true;
    }
    const behaviorRels: Array<{ attribute: string; behavior: string }> | undefined = (object as any)?.constructor
      ?.Metadata?.Relations?.behaviors;
    const beh = Array.isArray(behaviorRels) ? behaviorRels.find(b => b.attribute === property) : undefined;
    return beh?.behavior === "Webda/BinariesImpl";
  }

  /**
   * Hashes of a file to store, computed from its bytes: a hash or challenge set on the file is never trusted
   *
   * A preset hash that differs from the content is rejected; the file then carries the computed values, its size
   * included
   * @param file - the file to store
   * @returns the computed hash and challenge
   */
  protected async verifiedHashes(file: BinaryFile): Promise<{ hash: string; challenge: string }> {
    const computed = await file.computeHashes();
    if (file.hash && normalizeHash(file.hash) !== computed.hash) {
      throw new WebdaError.BadRequest("Hash does not match the content");
    }
    file.hash = computed.hash;
    file.challenge = computed.challenge;
    file.size = computed.size;
    return computed;
  }

  /**
   * Whether the hash is already linked to the object attribute (a collection item or the single binary)
   * @param object - the target object
   * @param property - the property name
   * @param hash - the binary hash
   * @param value - the attribute value to check, default to the object's
   * @returns true if linked
   */
  protected isLinked(
    object: CoreModelWithBinary,
    property: string,
    hash: string,
    value: any = object?.[property]
  ): boolean {
    if (this.isCollection(object, property)) {
      return Array.isArray(value) && value.some(i => i?.hash === hash);
    }
    return value?.hash !== undefined && value.hash === hash;
  }

  /**
   * The attribute value as stored: the object is re-loaded from its repository so a link made by a concurrent
   * request (another instance of the same object) is seen. Objects without a stored copy keep their own value.
   * @param object - the target object
   * @param property - the property name
   * @returns the attribute value
   */
  protected async getStoredValue(object: CoreModelWithBinary, property: string): Promise<any> {
    if (typeof (object as any)?.ref !== "function") {
      return object?.[property];
    }
    try {
      const fresh = await (object as any).ref().get();
      if (fresh) {
        return fresh[property];
      }
    } catch {
      // Not stored (yet): the in-memory value is the reference
    }
    return object?.[property];
  }

  /**
   * Whether the stored object still links a binary, read after its usage marker was removed: the same content may have
   * been attached again to the attribute
   * @param model - the model identifier of the object
   * @param uuid - the object uuid
   * @param property - the property name
   * @param hash - the binary hash
   * @returns false when the object does not exist or is deleted, or its model is unknown
   * @throws the error of the repository when the object cannot be read
   */
  protected async isStoredLink(model: string, uuid: string, property: string, hash: string): Promise<boolean> {
    let ref: any;
    try {
      ref = (useModel(model) as any).ref(uuid);
    } catch {
      return false;
    }
    let object: any;
    try {
      object = await ref.get();
    } catch (err) {
      // Repositories signal a miss with untyped errors: ask them whether the object exists instead
      if (await ref.exists()) throw err;
    }
    return !!object && !object.isDeleted?.() && this.isLinked(object, property, hash);
  }

  /**
   * Remove the link to a binary whose content was removed while it was attached
   * @param object - the target object
   * @param property - the property name
   * @param hash - the binary hash
   */
  protected async unlink(object: CoreModelWithBinary, property: string, hash: string): Promise<void> {
    const value = await this.getStoredValue(object, property);
    if (this.isLinked(object, property, hash, value)) {
      await object.patch(<any>{
        [property]: this.isCollection(object, property)
          ? [...(value as BinaryFileInfo[])].filter(info => info.hash !== hash)
          : undefined
      });
    }
  }

  /**
   * Ensure events are sent correctly after an upload and update the BinaryFileInfo in targetted object
   * @param object - the target object
   * @param property - the property name
   * @param fileInfo - the file information
   */
  async uploadSuccess(
    object: CoreModelWithBinary,
    property: string,
    fileInfo: BinaryFileInfo | { toBinaryFileInfo: () => BinaryFileInfo }
  ): Promise<void> {
    let file: BinaryFileInfo;
    // Ensure we do not have a full object
    if ("toBinaryFileInfo" in fileInfo && typeof fileInfo.toBinaryFileInfo === "function") {
      file = fileInfo.toBinaryFileInfo();
    } else {
      file = fileInfo as BinaryFileInfo;
    }
    // `.filter()` always returns an array, and an empty array is truthy —
    // the previous `if ((additionalAttr = filter(...)))` form fired on every
    // upload (legitimate or not), throwing with an empty `properties: `
    // suffix because `[].join(",")` is `""`. Compare length instead.
    const additionalAttr = Object.keys(file).filter(
      k => !["name", "size", "mimetype", "hash", "challenge", "metadata"].includes(k)
    );
    if (additionalAttr.length > 0) {
      throw new Error(
        "Invalid file object it should be a plain BinaryFileInfo found additional properties: " +
          additionalAttr.join(",")
      );
    }
    // The challenge is the proof of possession of the content: it is never persisted on the object (readers of the
    // object would learn it and could attach the binary to their own objects)
    const { challenge: _challenge, ...stored } = file;
    file = stored;
    if (file.mimetype !== undefined) {
      file.mimetype = safeMediaType(file.mimetype);
    }
    // Persist the BinaryFileInfo on the parent model: collections (`BinariesImpl` and subclasses) append,
    // a single `Binary` is replaced.
    // The dedup runs on the stored value, re-loaded here: two concurrent uploads of the same hash on the same object
    // both re-loading before either patched remain the residual window (no conditional update on the attribute)
    const storedValue = await this.getStoredValue(object, property);
    const linked = file.hash !== undefined && this.isLinked(object, property, file.hash, storedValue);
    if (this.isCollection(object, property)) {
      const current: BinaryFileInfo[] = Array.isArray(storedValue) ? [...(storedValue as BinaryFileInfo[])] : [];
      // Idempotent push: an already linked hash is not appended again
      if (!linked) {
        this.checkBinariesCount(object, property, current.length);
        current.push(file);
      }
      await object.patch(<any>{ [property]: current });
    } else {
      await object.patch(<any>{ [property]: file });
    }
    this.metrics.upload.inc();
    if (!linked) {
      await this.emit("Binary.UploadSuccess", { object: file, service: this, target: object });
    }
  }

  /**
   * Cascade the deletion of an object to one of its binaries: only the usage of (model, attribute, uuid) is
   * removed, never the usage of another object sharing the deduplicated data
   *
   * @param info of the map
   * @param uuid of the object
   * @param attribute - the binary attribute holding the map
   * @param model - the model identifier of the object
   */
  abstract cascadeDelete(info: BinaryMap, uuid: string, attribute: string, model: string): Promise<void>;

  /**
   * Delete success
   * @param targetStore - the target store
   * @param object - the target object
   * @param property - the property name
   * @param index - the index
   * @returns the result
   */
  async deleteSuccess(object: CoreModelWithBinary, property: string, index?: number) {
    const isCollection = this.isCollection(object, property);

    const raw = object[property];
    const info: BinaryMap = <BinaryMap>(isCollection && index !== undefined && Array.isArray(raw) ? raw[index] : raw);

    if (isCollection) {
      const current: BinaryFileInfo[] = Array.isArray(object[property])
        ? [...(object[property] as BinaryFileInfo[])]
        : [];
      if (index !== undefined && index >= 0 && index < current.length) {
        current.splice(index, 1);
      }
      await object.patch(<any>{ [property]: current });
    } else {
      await object.patch(<any>{ [property]: undefined });
    }

    await this.emit("Binary.Delete", {
      object: info,
      service: this
    });
    this.metrics.delete.inc();
  }

  /**
   * Get file either from multipart post or raw
   * @param req - the request
   * @param info - what the caller already read of the file: it wins over the parameters of the request
   * @param info.name - the name of the file
   * @param info.mimetype - its media type
   * @param info.size - its size in bytes
   * @returns the result
   */
  async getFile(
    req: IOperationContext,
    info: { name?: string; mimetype?: string; size?: number } = {}
  ): Promise<BinaryFile> {
    const parameters = req.getParameters();
    const size = info.size ?? parameters.size;
    let mimetype = info.mimetype ?? parameters.mimetype;
    let name = info.name ?? parameters.name;
    // A size that is not a number is refused too
    if (size !== undefined && !(size <= this.parameters.maxFileSize)) {
      throw new WebdaError.BadRequest("File too big");
    }
    const file = await req.getRawInput(size ?? this.parameters.maxFileSize);
    const buffer = Buffer.from(file);
    // The raw body is described by its Content-Type (a multipart one describes the envelope, not the file)
    const contentType =
      req instanceof WebContext ? req.getHttpContext()?.getUniqueHeader("content-type", "").split(";")[0].trim() : "";
    if (contentType && !contentType.toLowerCase().startsWith("multipart/")) {
      mimetype ??= contentType;
    }
    mimetype = announcedMediaType(mimetype) || "application/octet-stream";
    name ??= "data.bin";
    return new MemoryBinaryFile(buffer, {
      mimetype,
      name: name,
      hash: crypto.createHash("md5").update(buffer).digest("hex"),
      // md5("WEBDA" || bytes): the bytes are hashed as is, not decoded as a string
      challenge: crypto.createHash("md5").update("WEBDA").update(buffer).digest("hex")
    });
  }

  /**
   * Return the name of the service for OpenAPI
   * @returns the result string
   */
  protected getOperationName(): string {
    return this.name.toLowerCase() === "binary" ? "" : this.name;
  }

  /**
   * Based on the request parameter verify it match a known mapping
   * @param ctx - the operation context
   * @returns the result
   */
  protected verifyMapAndStore(ctx: IOperationContext): IStore | null {
    // Check for model
    if (this.handleBinary(ctx.parameter("model"), ctx.parameter("property")) === -1) {
      throw new WebdaError.NotFound("Model not managed by this store");
    }
    // TODO: Refactor
    return null; //<IStore>useCore().getModelStore(useModel(ctx.parameter("model")));
  }

  /**
   * Attach a direct upload once the client declares it finished, after verifying the uploaded object
   *
   * By default no pending upload is managed so throws 404
   *
   * @param object - the model owning the binary
   * @param property - the binary attribute
   * @param hash - the hash announced in the challenge
   */
  async completeUpload(object: CoreModelWithBinary, property: string, hash: string): Promise<void> {
    throw new WebdaError.NotFound("No pending upload");
  }

  /**
   * By default no challenge is managed so throws 404
   *
   * @param args - additional arguments
   */
  async putRedirectUrl(
    ...args: any
  ): Promise<{ url: string; method?: string; headers?: { [key: string]: string } } | undefined> {
    // Dont handle the redirect url
    throw new WebdaError.NotFound("No redirect url");
  }
}
