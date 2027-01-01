import * as crypto from "crypto";
import * as fs from "fs";
import * as mime from "mime-types";
import * as path from "path";
import { Readable, Writable } from "stream";
import * as WebdaError from "../errors/errors.js";
import { Service } from "./service.js";
import { NotEnumerable, streamToBuffer, FileSize } from "@webda/utils";
import { useCore, useModelMetadata } from "../core/hooks.js";
import { useApplication, useModel, useModelId } from "../application/hooks.js";
import { ServiceParameters } from "./serviceparameters.js";
import { Counter } from "../metrics/metrics.js";
import { IOperationContext } from "../contexts/icontext.js";
import { IStore } from "../core/icore.js";
import { type Model, type Storable, WEBDA_STORAGE, useRepository } from "@webda/models";
import { Action } from "../models/decorator.js";
import { useContext } from "../contexts/execution.js";
import type { OperationContext } from "../contexts/operationcontext.js";
import { WebContext } from "../contexts/webcontext.js";

/**
 * Represent basic EventBinary
 */
export interface EventBinary {
  /**
   * Object
   */
  object: BinaryFileInfo;
  /**
   * Service
   */
  service: BinaryService;
}

/**
 * Event binary upload success interface
 */
export interface EventBinaryUploadSuccess<T extends Storable = Storable> extends EventBinary {
  /**
   * Target
   */
  target: T;
}

/**
 * Sent before metadata are updated to allow alteration of the modification
 */
export interface EventBinaryMetadataUpdate<T extends Storable = Storable> extends EventBinaryUploadSuccess<T> {
  /**
   * Target
   */
  target: T;
  /**
   * Metadata
   */
  metadata: BinaryMetadata;
}

/**
 * Emitted if binary does not exist
 */
export class BinaryNotFoundError extends WebdaError.CodeError {
  /** Create a new BinaryNotFoundError
   * @param hash - the binary hash
   * @param storeName - the binary service name
   */
  constructor(hash: string, storeName: string) {
    super("BINARY_NOTFOUND", `Binary not found ${hash} BinaryService(${storeName})`);
  }
}

/**
 * Binary file info interface
 */
export interface BinaryFileInfo<T extends object = {}> {
  /**
   * Hash of the binary
   */
  hash?: string;
  /**
   * Will be computed by the service
   *
   * hash of the content prefixed by 'WEBDA'
   */
  challenge?: string;
  /**
   * Size of the file
   */
  size: number;
  /**
   * Name of the file
   */
  name: string;
  /**
   * Mimetype
   */
  mimetype: string;
  /**
   * Metadatas stored along with the binary
   */
  metadata?: T;
}

/**
 * Represent files attached to a model
 */
export type BinaryFiles<T extends object = {}> = BinaryFileInfo<T>[];

/**
 * The file information of a binary attached to a model, as stored and as sent to clients: without the `challenge`
 * (the proof of possession, see {@link BinaryFileInfo})
 */
export interface StoredBinaryInfo<T extends object = {}> {
  /**
   * Hash of the binary
   */
  hash?: string;
  /**
   * Size of the file
   */
  size: number;
  /**
   * Name of the file
   */
  name: string;
  /**
   * Mimetype
   */
  mimetype: string;
  /**
   * Metadatas stored along with the binary
   */
  metadata?: T;
}

/**
 * Represent a file to store
 * @WebdaSchema
 */
export abstract class BinaryFile<T extends object = {}> implements BinaryFileInfo<T> {
  /**
   * Current name
   */
  name: string;
  /**
   * Original name
   */
  originalname?: string;
  /**
   * Size of the binary
   */
  size: number;
  /**
   * Mimetype of the binary
   */
  mimetype: string;
  /**
   * Proof of possession of the content: hash of the content prefixed by 'WEBDA', computed by the client of the
   * challenge and by the service on upload. Never persisted on a model nor sent to clients: it is not part of the
   * schema of a binary attribute
   * @SchemaIgnore
   */
  challenge?: string;
  /**
   * Will be computed by the service
   *
   * hash of the content
   */
  hash?: string;
  /**
   * Metadatas stored along with the binary
   */
  metadata?: T;

  /** Create a new BinaryFile
   * @param info - the binary file information
   */
  constructor(info: BinaryFileInfo<T>) {
    this.set(info);
  }

  /**
   * Set the information
   * @param info - the information object
   */
  set(info: BinaryFileInfo<T>) {
    this.name = info.name;
    this.challenge = info.challenge;
    this.hash = info.hash;
    this.mimetype = info.mimetype || "application/octet-stream";
    this.metadata = info.metadata || ({} as T);
    this.size = info.size;
  }

  /**
   * Retrieve a plain BinaryFileInfo object
   * @returns the result
   */
  toBinaryFileInfo(): BinaryFileInfo<T> {
    return {
      hash: this.hash,
      size: this.size,
      mimetype: this.mimetype,
      metadata: this.metadata,
      challenge: this.challenge,
      // Fallback on original name
      name: (this.name || this.originalname) as string
    };
  }

  abstract get(): Promise<Readable>;

  /**
   * Compute the hashes from the content, whatever hash or challenge is already set
   *
   * The hash is the md5 of the bytes, the challenge the md5 of "WEBDA" followed by the bytes
   * @returns the computed hash and challenge, and the number of bytes
   */
  public async computeHashes(): Promise<{ hash: string; challenge: string; size: number }> {
    // Using MD5 as S3 content verification use md5
    const hash = crypto.createHash("md5");
    const challenge = crypto.createHash("md5").update("WEBDA");
    let size = 0;
    const stream = await this.get();
    await new Promise<void>((resolve, reject) => {
      stream.on("error", err => reject(err));
      stream.on("end", () => resolve());
      stream.on("data", chunk => {
        const buffer = Buffer.from(chunk);
        hash.update(buffer);
        challenge.update(buffer);
        size += buffer.length;
      });
    });
    return { hash: hash.digest("hex"), challenge: challenge.digest("hex"), size };
  }

  /**
   * Create hashes, computed from the content unless a hash is already set
   * @returns the result
   */
  public async getHashes(): Promise<{ hash: string; challenge: string }> {
    if (!this.hash) {
      const { hash, challenge } = await this.computeHashes();
      this.hash = hash;
      this.challenge = challenge;
    }
    return {
      hash: this.hash,
      challenge: this.challenge as string
    };
  }
}

/** BinaryFile backed by a local filesystem path */
export class LocalBinaryFile extends BinaryFile {
  /**
   * Path on the hard drive
   */
  path: string;

  /** Create a new LocalBinaryFile
   * @param filePath - path to the local file
   */
  constructor(filePath: string) {
    super({
      name: path.basename(filePath),
      size: fs.statSync(filePath).size,
      mimetype: mime.lookup(filePath) || "application/octet-stream"
    });
    this.path = filePath;
  }

  /**
   * @override
   */
  async get(): Promise<Readable> {
    return fs.createReadStream(this.path);
  }
}

/** BinaryFile backed by an in-memory Buffer */
export class MemoryBinaryFile extends BinaryFile {
  /**
   * Content
   */
  @NotEnumerable
  buffer: Buffer;

  /** Create a new MemoryBinaryFile
   * @param buffer - the binary content
   * @param info - optional file information, its size is always the one of the content
   */
  constructor(buffer: Buffer | string, info: Partial<BinaryFileInfo> = {}) {
    super({
      ...info,
      size: Buffer.byteLength(buffer),
      name: info.name || "data.bin",
      mimetype: info.mimetype || "application/octet-stream"
    });
    this.buffer = typeof buffer === "string" ? Buffer.from(buffer) : buffer;
  }

  /**
   * @override
   */
  async get(): Promise<Readable> {
    return Readable.from(this.buffer);
  }
}

/**
 * Define the metadata for a Binary
 */
export type BinaryMetadata = any;

/**
 * This is a map used to retrieve binary
 *
 * @class BinaryMap
 */
export class BinaryMap<T extends object = {}> extends BinaryFile<T> {
  /**
   * Link to the binary store
   */
  [WEBDA_STORAGE]: {
    service: BinaryService;
    __parent__?: { instance: Model; attribute: string };
  } = {} as any;

  /** Create a new BinaryMap
   * @param service - the binary service
   * @param obj - the binary file information
   */
  constructor(service: BinaryService, obj: BinaryFileInfo<T>) {
    super(obj);
    this.set(obj);
    this[WEBDA_STORAGE].service = service;
  }

  /**
   * Get the binary data
   *
   * @returns the result
   */
  get(): Promise<Readable> {
    return this.getService().get(this);
  }

  /**
   * The service storing this binary
   * @returns the BinaryService the map was created with
   */
  protected getService(): BinaryService {
    return this[WEBDA_STORAGE].service;
  }

  /**
   * A map never holds the challenge: maps persisted before it was hidden carry one, it is not loaded
   * @param info - the information object
   */
  set(info: BinaryFileInfo<T>): void {
    super.set(info);
    this.challenge = undefined;
  }

  /**
   * Client representation: the file information without the `challenge`, which is the proof of possession of the
   * content (md5 of "WEBDA" + content) and must never reach a reader of the object
   * @returns the file information
   */
  toJSON(): StoredBinaryInfo<T> {
    const { challenge: _challenge, ...info } = this.toBinaryFileInfo();
    return info;
  }

  /**
   * Get into a buffer
   * @returns the result
   */
  async getAsBuffer(): Promise<Buffer> {
    return BinaryService.streamToBuffer(await this.get());
  }

  /**
   * Download the binary to a path
   *
   * Shortcut to call {@link Binary.downloadTo} with current object
   *
   * @param filename - the filename
   * @returns the result
   */
  async downloadTo(filename: string): Promise<void> {
    return this.getService().downloadTo(this, filename);
  }
}

/**
 * One Binary instance — single-cardinality binary attribute on a CoreModel.
 *
 * Tagged as a Behavior so the compiler picks it up via the same path as every
 * other `@WebdaBehavior` class. Its `@Action`-decorated methods are exposed
 * as model-scoped operations (`<Model>.<Attribute>.<Action>`) and routed by
 * `RESTOperationsTransport.exposeBehaviorRoutes`.
 *
 * Constructor takes no required arguments because the transformer-emitted
 * `__hydrateBehaviors` calls `new Binary()` with zero args before stamping
 * the parent reference into `WEBDA_STORAGE["__parent__"]`. Legacy 2-arg
 * usage (`new Binary(attribute, model)`) is still supported for direct
 * callers and tests; when present, the constructor eagerly resolves the
 * service and copies the existing model attribute value so callers can call
 * `isEmpty()` and `hash`/`size` immediately.
 *
 * @readOnly
 * @WebdaBehavior Webda/Binary
 */
export class Binary<T extends object = {}> extends BinaryMap<T> {
  // NOTE: do NOT redeclare `[WEBDA_STORAGE]` as a field here — class field
  // initializers in the subclass run AFTER `super()` returns and OVERWRITE
  // whatever BinaryMap (and BinaryFile before it) stored. We rely on the
  // inherited `[WEBDA_STORAGE]: { service: BinaryService } = {}` from
  // BinaryMap and stash the Behavior-specific `__parent__` key through a
  // typed cast at the assignment site.

  /** Create a new Binary.
   *
   * Callable with no arguments (the Behavior-hydration path the transformer
   * emits) or with the legacy `(attribute, model)` pair for direct
   * instantiation in tests / non-hydrated code.
   * @param attribute - the model attribute name (legacy form)
   * @param model - the parent model (legacy form)
   */
  constructor(attribute?: string, model?: Model) {
    // `super()` must be the constructor's first statement, unconditionally.
    // The decorator runtime injects instance initialisers right after it, and
    // with `super()` inside `if`/`else` there is nowhere correct to put them:
    // TypeScript 6 silently dropped them — so `@Action` `addInitializer` hooks
    // never ran for Binary — and tsgo runs them before `super()`, which throws
    // ReferenceError on `new Binary()`. TypeScript 6 also drops them when
    // any statement precedes `super()`, hence the repeated condition.
    //
    // Legacy eager wiring resolves the service and loads the existing data, so
    // callers can use `isEmpty()` / `.hash` / `.size` right away. The hydration
    // path (no arguments) leaves both unresolved: the generated
    // `__hydrateBehaviors` stamps `__parent__` afterwards and the public API
    // resolves the service lazily through `getService()`.
    super(
      attribute !== undefined && model !== undefined
        ? <any>useCore().getBinaryStore(model, attribute)
        : (undefined as any),
      attribute !== undefined && model !== undefined ? (model as Record<string, any>)[attribute] || {} : ({} as any)
    );
    if (attribute !== undefined && model !== undefined) {
      (this[WEBDA_STORAGE] as any)["__parent__"] = { instance: model, attribute };
    }
  }

  /**
   * Resolve the BinaryService lazily via the Behavior parent reference.
   *
   * The transformer-emitted `__hydrateBehaviors` writes
   * `WEBDA_STORAGE["__parent__"]` after construction, and the per-Behavior
   * `parent` getter (also emitted by the transformer) surfaces it as
   * `this.parent`. We resolve the service on first call and cache it on the
   * storage slot so subsequent calls don't re-walk the binary registry.
   *
   * @returns the BinaryService that owns this Binary's parent attribute
   */
  protected getService(): BinaryService {
    if (!this[WEBDA_STORAGE].service) {
      const parent = this.getParent();
      if (!parent) {
        throw new Error("Binary parent not yet wired — cannot resolve BinaryService");
      }
      this[WEBDA_STORAGE].service = useCore().getBinaryStore(parent.instance as any, parent.attribute) as BinaryService;
    }
    return this[WEBDA_STORAGE].service;
  }

  /**
   * Read the Behavior parent reference. The transformer-emitted `parent`
   * getter on `@WebdaBehavior` classes returns the same slot, but Binary
   * may also be used in code paths where the transformer hasn't run (e.g.
   * unit tests that hand-roll instances), so we read the slot directly.
   *
   * @returns the parent reference or undefined
   */
  protected getParent(): { instance: Storable; attribute: string } | undefined {
    return (this[WEBDA_STORAGE] as any)["__parent__"];
  }

  /**
   * Whether no content is attached. Derived from the hash rather than a flag: the generated `__hydrateBehaviors`
   * fills a loaded value with `Object.assign` (no `set()` call), so a flag would still say empty
   * @returns true when the binary holds no content
   */
  isEmpty(): boolean {
    return !this.hash;
  }

  /**
   * Replace the binary by uploading a new file. Direct programmatic use
   * (non-HTTP). Equivalent to the `attach(...)` HTTP action minus the
   * context handling.
   * @param file - the binary file to upload
   * @returns the result
   */
  async upload(file: BinaryFile<T>): Promise<void> {
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binary parent not yet wired — cannot upload");
    }
    await this.getService().store(parent.instance, parent.attribute, file);
    this.set(file);
  }

  /**
   * Delete this binary from storage and clear local state.
   *
   * Exposed as a Behavior `@Action` (DELETE on `{uuid}/<attribute>/{hash}`).
   * The URL `{hash}` must match the current binary's hash; this guards
   * against accidental deletes when the client raced a metadata update.
   *
   * Migrated from `DomainService.binaryAction` (action="delete",
   * single-cardinality branch).
   * @param hash - the URL-supplied hash; must match `this.hash`
   */
  @Action({ rest: { route: "{hash}", method: "DELETE" } })
  async delete(hash: string): Promise<void> {
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binary parent not yet wired — cannot delete");
    }
    if (!this.hash || this.hash !== hash) {
      throw new WebdaError.BadRequest("Hash does not match");
    }
    await this.getService().delete(parent.instance, parent.attribute);
    this.set(<any>{});
  }

  /**
   * Direct (multipart / raw) upload from an HTTP request.
   *
   * `POST /<plural>/{uuid}/<attribute>` — accepts the binary content as the
   * request body, hashes it, stores it on the BinaryService, and updates
   * this Binary's metadata. Returns early if the new content's hash matches
   * what we already hold (idempotent on duplicate uploads).
   *
   * Migrated from `DomainService.binaryPut`; the parent-loading step is
   * unnecessary here because the Behavior is already attached to its parent
   * by `__hydrateBehaviors`.
   * @param name - the name of the file, from the query (`?name=me.png`)
   * @param mimetype - its media type, the `Content-Type` of the request by default
   * @param size - its size in bytes: a file announced as too big is refused before it is read
   */
  @Action({
    rest: { route: ".{?name?,mimetype?,size?}", method: "POST" },
    openapi: {
      post: {
        requestBody: {
          required: true,
          content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } }
        }
      }
    }
  })
  async attach(name?: string, mimetype?: string, size?: number): Promise<void> {
    const context = useContext<OperationContext>();
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binary parent not yet wired — cannot attach");
    }
    const service = this.getService();
    const file = await service.getFile(context, { name, mimetype, size });
    const { hash } = await file.getHashes();
    if (this.hash === hash) {
      return; // already linked — idempotent
    }
    await service.store(parent.instance, parent.attribute, file);
    this.set(file as unknown as BinaryFileInfo<T>);
  }

  /**
   * Challenge-based upload handshake.
   *
   * `PUT /<plural>/{uuid}/<attribute>` — the client sends `{ hash, challenge,
   * size?, name?, mimetype?, metadata? }`; we ask the BinaryService for a
   * pre-signed upload URL (or a "done" flag if dedup matched) and return it.
   *
   * Migrated from `DomainService.binaryChallenge`.
   * @param body - the challenge body forwarded by `resolveArguments`; falls
   *   back to `context.getInput()` when undefined.
   * @returns `{ url?, method?, headers?, done, md5 }`
   */
  @Action({ rest: { route: ".", method: "PUT" } })
  async attachChallenge(body?: BinaryFileInfo & { hash: string; challenge: string }): Promise<any> {
    const context = useContext<OperationContext>();
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binary parent not yet wired — cannot attachChallenge");
    }
    const service = this.getService();
    if (body === undefined) {
      body = await context.getInput();
    }
    body = normalizeHashes(body);
    checkHash(body?.hash);
    if (this.hash === body.hash) {
      return; // already linked
    }
    checkUploadSize(service, body);
    const mimetype = announcedMediaType(body.mimetype);
    if (mimetype !== undefined) {
      body.mimetype = mimetype;
    }
    const url = await service.putRedirectUrl(parent.instance, parent.attribute, body, context);
    const md5 = Buffer.from(body.hash, "hex").toString("base64");
    return {
      ...url,
      done: url === undefined,
      md5
    };
  }

  /**
   * Declare a direct upload finished.
   *
   * `POST /<plural>/{uuid}/<attribute>/complete/{hash}` — after the client PUT the bytes to the URL returned by
   * {@link attachChallenge}, the BinaryService verifies the uploaded object and only then attaches it. A no-op when
   * the hash is already linked.
   * @param hash - the hash announced in the challenge
   */
  @Action({ rest: { route: "complete/{hash}", method: "POST" } })
  async complete(hash: string): Promise<void> {
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binary parent not yet wired — cannot complete");
    }
    hash = normalizeHash(hash);
    checkHash(hash);
    if (this.hash === hash) {
      return; // already linked
    }
    await this.getService().completeUpload(<any>parent.instance, parent.attribute, hash);
  }

  /**
   * Stream the binary to the response, or 302-redirect to a signed URL.
   *
   * `GET /<plural>/{uuid}/<attribute>` — if the underlying BinaryService
   * supports redirect URLs (e.g. S3) we 302 to the signed URL; otherwise we
   * pipe the bytes directly through the response.
   *
   * Named `download` (not `get`) so the parent `BinaryMap.get(): Readable`
   * accessor isn't shadowed — Behavior @Action methods can't change the
   * parent type's contract, and a plain `get()` overload that returns
   * `void` would break callers that consume the Readable.
   *
   * Migrated from `DomainService.binaryGet` (single-cardinality branch).
   */
  @Action({
    rest: { route: ".", method: "GET" },
    openapi: {
      get: {
        responses: {
          "200": {
            description: "The file",
            content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } }
          },
          "302": { description: "Redirection to the file" }
        }
      }
    }
  })
  async download(): Promise<void> {
    const context = useContext<OperationContext>();
    const service = this.getService();
    if (!this.hash) {
      throw new WebdaError.NotFound("Object does not exist or attachment does not exist");
    }
    const url = await service.getRedirectUrlFromObject(
      this as unknown as BinaryMap,
      context,
      service.parameters?.urlExpiry
    );
    if (url === null) {
      // No redirect — stream directly through the response.
      await streamBinary(context, this, await service.get(this as unknown as BinaryMap));
    } else {
      context.writeHead(302, { Location: url });
    }
  }

  /**
   * Return a JSON `{ Location, Map }` describing where to fetch the binary.
   *
   * `GET /<plural>/{uuid}/<attribute>/url` — variant of `download()` that
   * returns the URL as JSON instead of redirecting. Used by clients that
   * want to discover the URL without following the redirect.
   *
   * Migrated from `DomainService.binaryGet`'s `returnUrl` branch.
   * @returns `{ Location, Map }`
   */
  @Action({ rest: { route: "url", method: "GET" } })
  async downloadUrl(): Promise<{ Location: string | undefined; Map: BinaryMap<T> }> {
    const context = useContext<OperationContext>();
    const service = this.getService();
    if (!this.hash) {
      throw new WebdaError.NotFound("Object does not exist or attachment does not exist");
    }
    const url = await service.getRedirectUrlFromObject(
      this as unknown as BinaryMap,
      context,
      service.parameters?.urlExpiry
    );
    if (url === null) {
      // No service-level signed URL: fall back to the same URL minus `/url`.
      if (context instanceof WebContext) {
        return {
          Location: context
            .getHttpContext()
            .getAbsoluteUrl()
            .replace(/\/url$/, ""),
          Map: this as unknown as BinaryMap<T>
        };
      }
      return { Location: undefined, Map: this as unknown as BinaryMap<T> };
    }
    return { Location: url, Map: this as unknown as BinaryMap<T> };
  }

  /**
   * Update the metadata sidecar attached to this binary.
   *
   * `PUT /<plural>/{uuid}/<attribute>/{hash}` — verifies the URL `{hash}`
   * matches the current binary, applies the new metadata, and persists via
   * `parent.instance.patch(...)`. Metadata payload is capped at 4 KB to
   * mirror the existing `DomainService.binaryAction` rule.
   *
   * Migrated from `DomainService.binaryAction` (action="metadata" branch).
   * @param hash - the URL-supplied hash; must match `this.hash`
   * @param metadata - the new metadata blob (≤ 4 KB JSON)
   */
  @Action({ rest: { route: "{hash}", method: "PUT" } })
  async setMetadata(hash: string, metadata: T): Promise<void> {
    const context = useContext<OperationContext>();
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binary parent not yet wired — cannot setMetadata");
    }
    if (this.hash !== hash) {
      throw new WebdaError.BadRequest("Hash does not match");
    }
    if (metadata === undefined) {
      metadata = await context.getInput();
    }
    if (JSON.stringify(metadata).length >= 4096) {
      throw new WebdaError.BadRequest("Metadata is too big: 4kb max");
    }
    this.metadata = metadata;
    await (parent.instance as any).patch({
      [parent.attribute]: this
    });
  }

  /**
   * Return undefined at runtime if no hash; the type annotation deliberately
   * narrows to the populated shape so the schema generator follows
   * `BinaryFileInfo<T>` for the Output/Stored schemas.
   * @returns the result
   */
  toJSON(): StoredBinaryInfo<T> {
    if (!this.hash) {
      return undefined as unknown as StoredBinaryInfo<T>;
    }
    return super.toJSON();
  }
}

/**
 * Define a Binary map stored in a Binaries collection
 */
export class BinariesItem<T extends object = {}> extends BinaryMap<T> {
  /**
   * [webda storage]
   */
  [WEBDA_STORAGE]: {
    service: BinaryService;
    parent: BinariesImpl<T>;
  } = {} as any;

  /** Create a new BinariesItem
   * @param parent - the parent binaries collection
   * @param info - the binary file information
   */
  constructor(parent: BinariesImpl<T>, info: BinaryFileInfo<T>) {
    super(parent[WEBDA_STORAGE].service as BinaryService, info);
    this[WEBDA_STORAGE].parent = parent;
  }
  /**
   * Replace the binary
   * @param id - the identifier
   * @param ctx - the operation context
   * @param file - the file path
   * @returns the result
   */
  async upload(file: BinaryFile<T>): Promise<void> {
    await this[WEBDA_STORAGE].parent.upload(file, this);
    this.set(file);
  }

  /**
   * Delete the binary, if you need to replace just use upload
   * @returns the result
   */
  async delete() {
    return this[WEBDA_STORAGE].parent.delete(this);
  }
}
/**
 * Define a collection of Binary — many-cardinality binary attribute.
 *
 * Tagged as a Behavior so its `@Action` methods register as
 * `<Model>.<Attribute>.<Action>` operations alongside Single-Binary ones.
 * Inherits from `Array<BinariesItem<T>>` so it preserves array semantics
 * (iteration, indexed access, JSON.stringify-as-array). The transformer
 * detects this Array-subclass shape and emits a push-based hydration
 * coercion — see `behaviors.ts:createHydrationBlock`.
 *
 * @readOnly
 * @WebdaBehavior Webda/BinariesImpl
 */
export class BinariesImpl<T extends object = {}> extends Array<BinariesItem<T>> {
  /**
   * [webda storage]
   */
  protected [WEBDA_STORAGE]: {
    service?: BinaryService;
    [key: string]: any;
  } = {} as any;

  /**
   * Bind this collection to a model and attribute, populating from existing binary data.
   *
   * Legacy entry-point used by code that constructs a `BinariesImpl()`
   * directly (tests, manual instantiation). The Behavior-hydration path the
   * transformer emits writes `WEBDA_STORAGE["__parent__"]` instead and
   * never calls `assign`.
   *
   * @param model - the model to use
   * @param attribute - the attribute name
   * @returns this for chaining
   */
  assign(model: Model, attribute: string): this {
    this[WEBDA_STORAGE]["__parent__"] = { instance: model, attribute };
    for (const binary of (model as Record<string, any>)[attribute] || []) {
      this.push(binary);
    }
    this[WEBDA_STORAGE].service = <BinaryService>useCore().getBinaryStore(model, attribute);
    return this;
  }

  /**
   * Resolve the BinaryService lazily via the Behavior parent reference.
   *
   * Mirrors `Binary.getService()`. The transformer-emitted parent slot
   * (`WEBDA_STORAGE["__parent__"]`) is the source of truth.
   *
   * @returns the BinaryService for this collection's parent attribute
   */
  protected getService(): BinaryService {
    if (!this[WEBDA_STORAGE].service) {
      const parent = this.getParent();
      if (!parent) {
        throw new Error("Binaries parent not yet wired — cannot resolve BinaryService");
      }
      this[WEBDA_STORAGE].service = useCore().getBinaryStore(parent.instance as any, parent.attribute) as BinaryService;
    }
    return this[WEBDA_STORAGE].service;
  }

  /**
   * Read the Behavior parent reference. Mirrors `Binary.getParent()`.
   * @returns the parent reference or undefined
   */
  protected getParent(): { instance: Storable; attribute: string } | undefined {
    return (this[WEBDA_STORAGE] as any)["__parent__"];
  }

  /**
   * Pop operation
   * @throws Readonly collection
   */
  pop(): BinariesItem<T> {
    throw new Error("Readonly");
  }
  /**
   * Perform slice
   * @throws Readonly collection
   */
  slice(): BinariesItem<T>[] {
    throw new Error("Readonly");
  }
  /**
   * Unshift operation
   * @throws Readonly collection
   */
  unshift(): number {
    throw new Error("Readonly");
  }
  /**
   * Shift operation
   * @throws Readonly collection
   */
  shift(): BinariesItem<T> {
    throw new Error("Readonly");
  }
  /**
   * Add binary items, wrapping plain objects in BinariesItem
   * @param args - additional arguments
   * @returns the result number
   */
  push(...args: any[]): number {
    return super.push(...args.map(arg => (arg instanceof BinariesItem ? arg : new BinariesItem(this, arg))));
  }

  /**
   * Upload a file to this model. Direct programmatic API (non-HTTP).
   * @param file - the file path
   * @param replace - whether to replace existing
   */
  async upload(file: BinaryFile<T>, replace?: BinariesItem<T>): Promise<void> {
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binaries parent not yet wired — cannot upload");
    }
    await this.getService().store(parent.instance, parent.attribute, file);
    // Should call the store first
    super.push(new BinariesItem(this, file));
    if (replace) {
      await this.delete(replace);
    }
  }

  /**
   * Delete an item by reference or index. Direct programmatic API (non-HTTP).
   * @param item - the item to delete
   */
  async delete(item: BinariesItem<T>): Promise<void> {
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binaries parent not yet wired — cannot delete");
    }
    let itemIndex = this.indexOf(item);
    if (itemIndex === -1) {
      throw new Error("Item not found");
    }
    await this.getService().delete(parent.instance, parent.attribute, itemIndex);
    itemIndex = this.indexOf(item);
    if (itemIndex >= 0) {
      // Call store delete here
      this.splice(itemIndex, 1);
    }
  }

  /**
   * Direct (multipart / raw) upload from an HTTP request. Pushes a new item
   * onto the collection.
   *
   * `POST /<plural>/{uuid}/<attribute>` — same shape as `Binary.attach` but
   * pushes the new file rather than replacing the existing one.
   * Migrated from `DomainService.binaryPut` (MANY-cardinality branch).
   * @param name - the name of the file, from the query (`?name=me.png`)
   * @param mimetype - its media type, the `Content-Type` of the request by default
   * @param size - its size in bytes: a file announced as too big is refused before it is read
   */
  @Action({
    rest: { route: ".{?name?,mimetype?,size?}", method: "POST" },
    openapi: {
      post: {
        requestBody: {
          required: true,
          content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } }
        }
      }
    }
  })
  async attach(name?: string, mimetype?: string, size?: number): Promise<void> {
    const context = useContext<OperationContext>();
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binaries parent not yet wired — cannot attach");
    }
    const service = this.getService();
    const file = await service.getFile(context, { name, mimetype, size });
    const { hash } = await file.getHashes();
    if (this.find(item => item.hash === hash)) {
      return; // dedup
    }
    service.checkBinariesCount(<any>parent.instance, parent.attribute, this.length);
    await service.store(parent.instance, parent.attribute, file);
    super.push(new BinariesItem(this, file as unknown as BinaryFileInfo<T>));
  }

  /**
   * Challenge-based upload handshake for the next item.
   *
   * `PUT /<plural>/{uuid}/<attribute>` — request a pre-signed upload URL
   * for a new item identified by `{ hash, challenge, ... }`. Returns the
   * URL or a `done` flag if dedup matched.
   *
   * Migrated from `DomainService.binaryChallenge` (MANY-cardinality branch).
   * @param body - the challenge body; falls back to `context.getInput()`
   * @returns `{ url?, method?, headers?, done, md5 }`
   */
  @Action({ rest: { route: ".", method: "PUT" } })
  async attachChallenge(body?: BinaryFileInfo & { hash: string; challenge: string }): Promise<any> {
    const context = useContext<OperationContext>();
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binaries parent not yet wired — cannot attachChallenge");
    }
    const service = this.getService();
    if (body === undefined) {
      body = await context.getInput();
    }
    body = normalizeHashes(body);
    checkHash(body?.hash);
    if (this.find(item => item.hash === body.hash)) {
      return; // dedup
    }
    service.checkBinariesCount(<any>parent.instance, parent.attribute, this.length);
    checkUploadSize(service, body);
    const mimetype = announcedMediaType(body.mimetype);
    if (mimetype !== undefined) {
      body.mimetype = mimetype;
    }
    const url = await service.putRedirectUrl(parent.instance, parent.attribute, body, context);
    const md5 = Buffer.from(body.hash, "hex").toString("base64");
    return {
      ...url,
      done: url === undefined,
      md5
    };
  }

  /**
   * Declare a direct upload of a new item finished.
   *
   * `POST /<plural>/{uuid}/<attribute>/complete/{hash}` — the BinaryService verifies the uploaded object, then
   * appends it. A no-op when the hash is already in the collection.
   * @param hash - the hash announced in the challenge
   */
  @Action({ rest: { route: "complete/{hash}", method: "POST" } })
  async complete(hash: string): Promise<void> {
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binaries parent not yet wired — cannot complete");
    }
    hash = normalizeHash(hash);
    checkHash(hash);
    if (this.find(item => item.hash === hash)) {
      return; // already linked
    }
    const service = this.getService();
    service.checkBinariesCount(<any>parent.instance, parent.attribute, this.length);
    await service.completeUpload(<any>parent.instance, parent.attribute, hash);
  }

  /**
   * Stream a single item to the response, or 302-redirect to a signed URL.
   *
   * `GET /<plural>/{uuid}/<attribute>/{index}` — locates the item by `index`
   * and behaves like `Binary.get` for that single entry.
   *
   * Migrated from `DomainService.binaryGet` (MANY-cardinality branch).
   * @param index - the item position in the collection
   */
  @Action({
    rest: { route: "{index}", method: "GET" },
    openapi: {
      get: {
        responses: {
          "200": {
            description: "The file",
            content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } }
          },
          "302": { description: "Redirection to the file" }
        }
      }
    }
  })
  async get(index: number): Promise<void> {
    const context = useContext<OperationContext>();
    const service = this.getService();
    const idx = itemIndex(index, this.length);
    if (idx < 0) {
      throw new WebdaError.NotFound("Object does not exist or attachment does not exist");
    }
    const file = this[idx];
    const url = await service.getRedirectUrlFromObject(file, context, service.parameters?.urlExpiry);
    if (url === null) {
      await streamBinary(context, file, await service.get(file));
    } else {
      context.writeHead(302, { Location: url });
    }
  }

  /**
   * Return a `{ Location, Map }` JSON for a single item.
   *
   * `GET /<plural>/{uuid}/<attribute>/{index}/url` — variant of `get` that
   * returns the URL as JSON instead of redirecting / streaming.
   *
   * Migrated from `DomainService.binaryGet`'s `returnUrl` branch
   * (MANY-cardinality).
   * @param index - the item position in the collection
   * @returns `{ Location, Map }`
   */
  @Action({ rest: { route: "{index}/url", method: "GET" } })
  async getUrl(index: number): Promise<{ Location: string | undefined; Map: BinaryMap<T> }> {
    const context = useContext<OperationContext>();
    const service = this.getService();
    const idx = itemIndex(index, this.length);
    if (idx < 0) {
      throw new WebdaError.NotFound("Object does not exist or attachment does not exist");
    }
    const file = this[idx];
    const url = await service.getRedirectUrlFromObject(file, context, service.parameters?.urlExpiry);
    if (url === null) {
      if (context instanceof WebContext) {
        return {
          Location: context
            .getHttpContext()
            .getAbsoluteUrl()
            .replace(/\/url$/, ""),
          Map: file
        };
      }
      return { Location: undefined, Map: file };
    }
    return { Location: url, Map: file };
  }

  /**
   * Delete a single item by `(index, hash)`.
   *
   * `DELETE /<plural>/{uuid}/<attribute>/{index}/{hash}` — the URL `{hash}`
   * must match the item at `{index}`. Removes from storage and from the
   * in-memory collection.
   *
   * Migrated from `DomainService.binaryAction` (action="delete",
   * MANY-cardinality branch).
   * @param index - the item position
   * @param hash - the URL-supplied hash; must match `this[index].hash`
   */
  @Action({ rest: { route: "{index}/{hash}", method: "DELETE" } })
  async deleteAt(index: number, hash: string): Promise<void> {
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binaries parent not yet wired — cannot delete");
    }
    const idx = itemIndex(index, this.length);
    const file = this[idx];
    if (!file || file.hash !== hash) {
      throw new WebdaError.BadRequest("Hash does not match");
    }
    await this.getService().delete(parent.instance, parent.attribute, idx);
    if (this[idx] && this[idx].hash === hash) {
      this.splice(idx, 1);
    }
  }

  /**
   * Update the metadata sidecar of a single item.
   *
   * `PUT /<plural>/{uuid}/<attribute>/{index}/{hash}` — verifies the hash,
   * applies the new metadata, and persists via `parent.instance.patch(...)`.
   * Metadata payload capped at 4 KB.
   *
   * Migrated from `DomainService.binaryAction` (action="metadata",
   * MANY-cardinality branch).
   * @param index - the item position
   * @param hash - the URL-supplied hash; must match `this[index].hash`
   * @param metadata - the new metadata blob (≤ 4 KB JSON)
   */
  @Action({ rest: { route: "{index}/{hash}", method: "PUT" } })
  async setMetadata(index: number, hash: string, metadata?: T): Promise<void> {
    const context = useContext<OperationContext>();
    const parent = this.getParent();
    if (!parent) {
      throw new Error("Binaries parent not yet wired — cannot setMetadata");
    }
    const idx = itemIndex(index, this.length);
    const file = this[idx];
    if (!file || file.hash !== hash) {
      throw new WebdaError.BadRequest("Hash does not match");
    }
    if (metadata === undefined) {
      metadata = await context.getInput();
    }
    if (JSON.stringify(metadata).length >= 4096) {
      throw new WebdaError.BadRequest("Metadata is too big: 4kb max");
    }
    file.metadata = metadata;
    await (parent.instance as any).patch({
      [parent.attribute]: this
    });
  }

  /**
   * Native array serialization. The transformer adds a Behavior-style
   * `toJSON` to every Behavior class unless the author defines one;
   * we override it explicitly so JSON.stringify produces a plain array of
   * items rather than an object keyed by indices.
   * @returns the result array
   */
  toJSON(): BinariesItem<T>[] {
    return Array.from(this);
  }
}

/**
 * Type-level alias for `BinariesImpl<T>`.
 *
 * Models declare `photos: Binaries<...>` rather than the more verbose
 * `photos: BinariesImpl<...>`; the compiler resolves this alias to the
 * `BinariesImpl` class declaration, picks up the `@WebdaBehavior` JSDoc
 * tag there, and registers the attribute as a Behavior. The runtime
 * shape (push/splice/index access plus `attach`, `attachChallenge`, `get`,
 * `getUrl`, `deleteAt`, `setMetadata`, `upload`) comes from
 * `BinariesImpl` directly.
 */
export type Binaries<T extends object = {}> = BinariesImpl<T>;

/**
 * Normalise a hexadecimal hash or challenge to lower case, so the same content is never named by two keys
 * @param hash - the hash as sent by a client
 * @returns the lower-case hash, or the value unchanged when it is not a string
 */
export function normalizeHash<T>(hash: T): T {
  return (typeof hash === "string" ? hash.toLowerCase() : hash) as T;
}

/**
 * Longest hash accepted in a storage path or key: the hexadecimal form of a 512-bit digest
 */
const MAX_HASH_LENGTH = 128;

/**
 * Reject a hash that cannot safely name a folder or an object key: every store derives the location of a content
 * from its hash, so it must be a non-empty hexadecimal string (no separator, no dot segment) of a bounded length.
 *
 * The stores compute md5 (32 characters), but the length is not pinned here: stores that are stricter keep their
 * own check on top of this one.
 * @param hash - the hash, as received from a client or read from a stored binary
 */
export function checkHash(hash: unknown): asserts hash is string {
  if (hash === undefined || hash === null || hash === "") {
    throw new WebdaError.BadRequest("Missing binary hash");
  }
  if (typeof hash !== "string" || hash.length > MAX_HASH_LENGTH || !/^[0-9a-fA-F]+$/.test(hash)) {
    throw new WebdaError.BadRequest("Invalid binary hash");
  }
}

/**
 * Position of an item in a binaries collection, from a route parameter
 * @param index - the index as received
 * @param length - the collection length
 * @returns the index, or -1 when it does not name an item
 */
function itemIndex(index: unknown, length: number): number {
  const idx = typeof index === "number" ? index : typeof index === "string" && /^\d+$/.test(index) ? Number(index) : -1;
  return Number.isInteger(idx) && idx >= 0 && idx < length ? idx : -1;
}

/**
 * Copy of a challenge body with its hash and challenge normalised to lower case
 * @param body - the challenge body
 * @returns the normalised copy
 */
export function normalizeHashes<T extends { hash?: string; challenge?: string }>(body: T | undefined): T | undefined {
  if (!body || typeof body !== "object") {
    return body;
  }
  return { ...body, hash: normalizeHash(body.hash), challenge: normalizeHash(body.challenge) } as T;
}

/**
 * Reject a direct-upload challenge with an invalid size (not a finite non-negative number) or one exceeding
 * `maxUploadSize`. When a limit is set the client must declare the size.
 * @param service - the binary service
 * @param service.parameters - its parameters
 * @param service.parameters.maxUploadSize - the size limit, if any
 * @param body - the challenge body
 * @param body.size - the declared size
 */
function checkUploadSize(service: { parameters?: { maxUploadSize?: number } }, body: { size?: number }) {
  const max = service.parameters?.maxUploadSize;
  if (body.size !== undefined && body.size !== null) {
    if (typeof body.size !== "number" || !Number.isFinite(body.size) || body.size < 0) {
      throw new WebdaError.BadRequest("Invalid size");
    }
  }
  if (max === undefined) {
    return;
  }
  if (typeof body.size !== "number") {
    throw new WebdaError.BadRequest("size is required");
  }
  if (body.size > max) {
    throw new WebdaError.BadRequest("File too big");
  }
}

/**
 * A token (RFC 9110, section 5.6.2)
 */
const TOKEN = /^[\w!#$%&'*+.^`|~-]+$/;

/**
 * Longest media type written, in characters
 */
const MAX_MEDIA_TYPE = 255;

/**
 * Longest media type read, in characters
 */
const MAX_MEDIA_TYPE_INPUT = 4096;

/**
 * Rewrite a content type so it can be sent in a `Content-Type` header (RFC 9110, section 8.3.1), in printable ASCII
 *
 * Browsers and libraries do not all write it strictly (`video/webm;codecs=vp8,opus`, `text/plain;`): it is written
 * again from its parts, names in lower case and values quoted when needed. A parameter that cannot be parsed, is
 * repeated, or does not fit is dropped
 * @param value - the content type
 * @returns the media type, undefined when the value has no valid `type/subtype`
 */
function normalizeMediaType(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_MEDIA_TYPE_INPUT) {
    return undefined;
  }
  const trim = (text: string) => text.replace(/^[ \t]+/, "").replace(/(?<![ \t])[ \t]+$/, "");
  const [essence] = value.split(";", 1);
  let result = trim(essence).toLowerCase();
  const names = result.split("/");
  if (names.length !== 2 || !names.every(name => TOKEN.test(name)) || result.length > MAX_MEDIA_TYPE) {
    return undefined;
  }
  const seen = new Set<string>();
  // A separator inside a quoted value does not end the parameter; a quote that is never closed is a plain character
  const parameters = value.substring(essence.length).match(/(?:[^;"]|"(?:[^"\\]|\\[^])*"|")+/g) ?? [];
  for (const parameter of parameters) {
    const equal = parameter.indexOf("=");
    const name = trim(parameter.substring(0, Math.max(equal, 0))).toLowerCase();
    const raw = trim(parameter.substring(equal + 1));
    const quoted = /^"((?:[^"\\]|\\[^])*)"$/.exec(raw);
    const content = quoted ? quoted[1].replace(/\\([^])/g, "$1") : raw;
    if (!TOKEN.test(name) || seen.has(name) || (!quoted && !/^[^"\\]+$/.test(raw)) || !/^[\x20-\x7e]*$/.test(content)) {
      continue;
    }
    const written = `; ${name}=${TOKEN.test(content) ? content : `"${content.replace(/["\\]/g, "\\$&")}"`}`;
    if (result.length + written.length <= MAX_MEDIA_TYPE) {
      seen.add(name);
      result += written;
    }
  }
  return result;
}

/**
 * The media type to store or serve a binary with
 * @param value - the content type, chosen by the uploader
 * @returns the normalised media type, `application/octet-stream` when the value is not one
 */
export function safeMediaType(value: unknown): string {
  return normalizeMediaType(value) ?? "application/octet-stream";
}

/**
 * Normalise an announced content type, and reject one that is not a media type. None (or an empty one: a browser that
 * does not know the type of a file) is accepted
 * @param mimetype - the announced content type
 * @returns the normalised media type, or the value when none is announced
 */
function announcedMediaType(mimetype: any): string | undefined {
  if (mimetype === undefined || mimetype === null || mimetype === "") {
    return mimetype;
  }
  const normalized = normalizeMediaType(mimetype);
  if (normalized === undefined) {
    throw new WebdaError.BadRequest("Invalid mimetype");
  }
  return normalized;
}

/**
 * Longest file name sent in a `Content-Disposition` header, in characters
 */
const MAX_DISPOSITION_NAME = 255;

/**
 * Build the `Content-Disposition` header of a download (RFC 6266) for a file name chosen by an uploader
 *
 * The name is sent twice: a quoted ASCII fallback for old clients and an RFC 5987 UTF-8 `filename*`. Control
 * characters and the ones that reorder the displayed text are dropped, and quotes, backslashes, separators and
 * non-ASCII characters never reach the quoted form, so a name can neither end the header nor add a parameter to it
 * @param name - the file name, as stored with the binary
 * @returns the header value
 */
export function attachmentDisposition(name?: unknown): string {
  if (typeof name !== "string") {
    return "attachment";
  }
  const clean = Array.from(
    name
      .replace(/[\x00-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
      // A lone surrogate has no UTF-8 form
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
  )
    .slice(0, MAX_DISPOSITION_NAME)
    .join("");
  if (!clean) {
    return "attachment";
  }
  const fallback = clean.replace(/[^\x20-\x7e]|["\\/%]/g, "_");
  // encodeURIComponent keeps ' ( ) * which are not valid in an RFC 5987 value
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * Response headers of a stored binary sent by the framework itself
 *
 * The content type and the name were chosen by the uploader, and the response is served from the origin of the
 * application: the binary is always a download (`attachment`), its type is never guessed by the browser and, would
 * it still be opened as a document, it runs in a sandbox without any resource. A content type that is not a media
 * type is replaced by `application/octet-stream`. There is no `Content-Length`: the stored size may be the one the
 * uploader announced, and a length that differs from the content corrupts the connection.
 * @param info - the stored binary information
 * @param info.mimetype - its content type
 * @param info.name - its file name
 * @returns the headers
 */
export function binaryDownloadHeaders(info: { mimetype?: unknown; name?: unknown }): Record<string, string> {
  return {
    "Content-Type": safeMediaType(info.mimetype),
    "Content-Disposition": attachmentDisposition(info.name),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox"
  };
}

/**
 * Send a stored binary as the response of an operation: the download headers first, then the content
 *
 * The headers are flushed before the first byte: written to the response stream directly, the content would leave
 * with the default headers of the transport, without content type. When the content cannot be read to its end the
 * response is destroyed, so the client does not take a part for the whole. The content is released in every case
 * @param context - the operation context
 * @param info - the stored binary information
 * @param info.mimetype - its content type
 * @param info.name - its file name
 * @param content - its content
 */
export async function streamBinary(
  context: OperationContext,
  info: { mimetype?: unknown; name?: unknown },
  content: Readable
): Promise<void> {
  context.writeHead(200, binaryDownloadHeaders(info));
  // A stream that fails without a listener is an uncaught exception, while the headers are sent too
  let failure: { err: any } | undefined;
  content.on("error", err => (failure ??= { err }));
  let output: Writable;
  try {
    output = await context.getOutputStream();
  } catch (err) {
    content.destroy();
    throw err;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (complete: () => void) => {
      if (settled) return;
      settled = true;
      // Whatever the outcome: `finish` does not mean sent, an HTTP/2 response emits it when its client cancels too
      content.destroy();
      complete();
    };
    const fail = (err: any) =>
      settle(() => {
        output.destroy(err);
        reject(err);
      });
    const closedEarly = () => fail(new Error("The binary content closed before its end"));
    // The client left before the content was ready: `close` is not emitted again
    if (output.destroyed || (output as any).stream?.destroyed) {
      return settle(resolve);
    }
    output.on("error", (err: any) => (err?.code === "ERR_STREAM_PREMATURE_CLOSE" ? settle(resolve) : fail(err)));
    output.on("finish", () => settle(resolve));
    // Closed before it finished: the client went away
    output.on("close", () => settle(resolve));
    // Destroyed with an error that is not emitted yet, or already emitted
    const failed = failure?.err ?? content.errored;
    if (failed) {
      return fail(failed);
    }
    if (content.destroyed) {
      return closedEarly();
    }
    let ended = false;
    content.on("error", fail);
    content.on("end", () => (ended = true));
    content.on("close", () => ended || closedEarly());
    content.pipe(output);
  });
}

/** Parameters for BinaryService, defining model mappings and max upload size */
export class BinaryParameters extends ServiceParameters {
  /**
   * max file size
   */
  protected _maxFileSize: number;
  /**
   * Max upload size
   */
  protected _maxUploadSize?: number;
  /**
   * Lifetime in seconds of the signed URLs
   *
   * @default 30
   */
  urlExpiry: number;
  /**
   * Maximum number of binaries a collection attribute (`Binaries`) holds, when the attribute of the model does not
   * declare its own with `@maxItems`
   *
   * @default 100
   */
  maxBinaries: number;
  /**
   * Define the map of models
   * * indicates all models
   *
   * key is a Store name
   * the string[] represent all valids attributes to store files in * indicates all attributes
   *
   * @default {"*": ["*"]}
   */
  models: { [key: /** Store service name @serviceName */ string]: /** Model names @modelName */ string[] };

  /**
   * Define the maximum filesize to accept as direct upload (in bytes, or a size string like `"10M"` / `"10 MB"`)
   *
   * @default "10 MB"
   */
  set maxFileSize(value: number | string | FileSize) {
    this._maxFileSize = new FileSize(value).valueOf();
  }
  /**
   * Maximum size accepted for a direct-to-bucket upload (in bytes, or a size string like `"2 GB"`): the challenge
   * must then announce a `size` within it
   * @returns the limit in bytes, `"100 MB"` unless configured; undefined when code removed it
   */
  get maxUploadSize(): number | undefined {
    return this._maxUploadSize;
  }
  /**
   * Maximum size accepted for a direct-to-bucket upload (in bytes, or a size string like `"2 GB"`): the challenge
   * must then announce a `size` within it
   *
   * @default "100 MB"
   */
  set maxUploadSize(value: number | string | FileSize | undefined) {
    this._maxUploadSize = value === undefined ? undefined : new FileSize(value).valueOf();
  }

  /**
   * Define the maximum filesize to accept as direct upload (in bytes, or a size string like `"10M"` / `"10 MB"`)
   * @returns the limit in bytes
   */
  get maxFileSize(): number {
    return this._maxFileSize;
  }

  /**
   * Load parameters with defaults for model mappings and max file size
   * @param params - the service parameters
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    // Store all models in it by default
    this.models ??= {
      "*": ["*"]
    };
    this.maxFileSize = new FileSize(params.maxFileSize ?? "10 MB").valueOf();
    this.maxUploadSize = params.maxUploadSize ?? "100 MB";
    return this;
  }
}

/**
 * Binary events type definition
 */
export type BinaryEvents = {
  /**
   * Emitted when someone download a binary
   */
  "Binary.Get": EventBinary;
  "Binary.UploadSuccess": EventBinaryUploadSuccess;
  "Binary.MetadataUpdate": EventBinaryMetadataUpdate;
  "Binary.MetadataUpdated": EventBinaryUploadSuccess;
  "Binary.Create": EventBinaryUploadSuccess;
  "Binary.Delete": EventBinary;
};

/**
 * Define a BinaryModel with infinite field for binary map
 */
export type CoreModelWithBinary<T = { [key: string]: BinaryMap[] | BinaryMap }> = Model & T;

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
