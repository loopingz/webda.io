import { Bucket, File, Storage as GCS, GetSignedUrlConfig, StorageOptions } from "@google-cloud/storage";
import {
  attachmentDisposition,
  BinaryFile,
  BinaryFileInfo,
  BinaryMap,
  CloudBinary,
  CloudBinaryParameters,
  ContentBody,
  ContentCredentialNotFoundError,
  ContentExistsError,
  ContentGetOptions,
  ContentInfo,
  ContentNotFoundError,
  ContentPutOptions,
  CoreModel,
  CoreModelWithBinary,
  lookupMimeType,
  normalizeHash,
  OperationContext,
  parseContentUrl,
  safeMediaType,
  SecretString,
  toReadable,
  useModelId
} from "@webda/core";
import { StorageFinder, Throttler } from "@webda/utils";
import { GoogleAuth, PassThroughClient } from "google-auth-library";
import { randomUUID } from "crypto";
import { createReadStream } from "fs";
import * as mime from "mime-types";
import { Readable, Stream, Writable } from "node:stream";
import { checkHash, WebdaError } from "@webda/core";
import { pipeline } from "node:stream/promises";

/**
 * Storage object type definition
 */
export type StorageObject = {
  key: string;

  /**
   * bucket is an option,
   * if not provided: it will get the DEFAULT_BUCKET set from environment variable
   */
  bucket?: string;
};

/**
 * Download params type definition
 */
export type DownloadParams = StorageObject & {
  localPath: string;
};

/**
 * Put object params type definition
 */
export type PutObjectParams = StorageObject & {
  localPath?: string;
  content?: string | Buffer;
};

/**
 * Signed URL params type definition
 */
export type SignedUrlParams = StorageObject & {
  expires?: number;
  action: "read" | "write" | "delete";
  contentMd5?: string;
  contentType?: string;
  extensionHeaders?: { [key: string]: string };
  responseDisposition?: string;
  responseType?: string;
  queryParams?: { [key: string]: string };
};

/**
 * Storage object meta type definition
 */
export type StorageObjectMeta = {
  size: number;
  contentType: string;
};

/**
 * Configuration for {@link Storage}
 */
export class StorageParameters extends CloudBinaryParameters {
  /**
   * Bucket to store binaries in
   */
  bucket!: string;
  /**
   * Specify endpoint for GCS
   */
  endpoint?: string;
  /**
   * Allowlist of endpoints selectable through `?endpoint=` in content URLs.
   * URL-selected endpoints are rejected unless matched against this list.
   */
  allowedEndpoints?: string[];
  /** Default service account credentials, otherwise application default credentials are used. */
  credentials?: StorageOptions["credentials"];
  /** Path to the default service account key file. */
  keyFilename?: string;
  /** Project used with the default credentials. */
  projectId?: string;
  /** Named credentials selectable through `?credential=<name>` in content URLs. */
  credentialProfiles?: Record<string, Pick<StorageOptions, "credentials" | "keyFilename" | "projectId">>;
  /**
   * Send the requests without Google authentication, for an emulator such as fake-gcs-server
   *
   * The credentials are never exchanged for an access token, they are only used to sign URLs.
   * Never enable it against Google Cloud Storage.
   *
   * @default false
   */
  unauthenticated?: boolean;
}

/**
 * Google authentication that signs with its credentials but sends its requests unauthenticated
 *
 * The GCS client authenticates every request, even on a custom endpoint: with the fake credentials
 * of an emulator the token exchange fails before the emulator is reached. This keeps the
 * credentials for what works offline (signed URLs) and leaves the requests untouched.
 */
export class UnauthenticatedGoogleAuth extends GoogleAuth {
  /** Client sending the requests as they are */
  private passThrough = new PassThroughClient();

  /**
   * Send a request without authentication
   * @param opts - the request
   * @returns the response
   */
  request<T>(opts: Parameters<GoogleAuth["request"]>[0]): ReturnType<typeof PassThroughClient.prototype.request<T>> {
    return this.passThrough.request<T>(opts);
  }
}

/**
 * Google Storage Finder implementation
 */
export class GCSFinder implements StorageFinder {
  /**
   * Storage
   */
  private _storage: GCS;
  /**
   * Create a new GCSFinder instance
   * @param options - GCS client options
   */
  constructor(options?: StorageOptions) {
    this._storage = new GCS(options);
  }

  /**
   * Get info from url
   * @param path - the gs:// or gcs:// url
   * @returns the bucket and key
   */
  getInfo(path: string): { bucket: string; key: string } {
    const { scheme, bucket, key } = parseContentUrl(path);
    if ((scheme !== "gs" && scheme !== "gcs") || !bucket) {
      throw new Error("Invalid protocol path should be gs://bucket/key");
    }
    return {
      bucket,
      key
    };
  }

  /**
   * Depth or options is ignored
   * @override
   * @param path - the gs:// url to walk
   * @param processor - called for each file found
   * @param _options - ignored
   * @param _depth - ignored
   */
  async walk(
    path: string,
    processor: (filepath: string) => void,
    _options?: { followSymlinks?: boolean; resolveSymlink?: boolean; includeDir?: boolean; maxDepth?: number },
    _depth?: number
  ): Promise<void> {
    const { bucket, key } = this.getInfo(path);
    let pageToken: string | undefined;
    do {
      const query = pageToken ? { prefix: key, pageToken } : { prefix: key };
      const res = await this._storage.bucket(bucket).getFiles(query);
      for (const file of res[0]) {
        processor(`${path}${file.name}`);
      }
      pageToken = res[1]?.pageToken;
    } while (pageToken);
  }

  /**
   * Find files under a gs:// url
   * @param currentPath - the gs:// url to search
   * @param options - only `filterPattern` and `processor` are used
   * @returns the files found
   */
  async find(
    currentPath: string,
    options?: { includeDir?: boolean; maxDepth?: number } & {
      filterPattern?: RegExp;
      processor?: (filepath: string) => void;
    }
  ): Promise<string[]> {
    const res: string[] = [];
    await this.walk(currentPath, f => {
      if (options?.filterPattern && !options.filterPattern.test(f)) {
        return;
      }
      if (options?.processor) {
        options.processor(f);
      }
      res.push(f);
    });
    return res;
  }

  /**
   * Get a write stream
   * @param path - the gs:// url
   * @returns the write stream
   */
  async getWriteStream(path: string): Promise<Writable> {
    const { bucket, key } = this.getInfo(path);
    return this._storage.bucket(bucket).file(key).createWriteStream();
  }

  /**
   * Get a read stream
   * @param path - the gs:// url
   * @returns the read stream
   */
  async getReadStream(path: string): Promise<Readable> {
    const { bucket, key } = this.getInfo(path);
    return this._storage.bucket(bucket).file(key).createReadStream();
  }
}

/**
 * Storage handles the storage of binary on a Google Cloud Storage bucket
 *
 * See Binary the general interface
 * @WebdaModda GoogleCloudStorage
 */
export default class Storage<T extends StorageParameters = StorageParameters> extends CloudBinary<T> {
  /**
   * Schemes
   */
  readonly schemes = ["gs", "gcs"];
  /**
   * Storage
   */
  private _storage?: GCS;
  /**
   * Content clients
   */
  private contentClients = new Map<string, GCS>();

  /**
   * Release URL-selected clients when the service stops.
   */
  async stop(): Promise<void> {
    this.contentClients.clear();
    await super.stop();
  }
  /**
   * GCS client, created on first use
   * @returns the GCS client
   */
  private get storage(): GCS {
    if (!this._storage) {
      this._storage = this.createClient(
        {
          credentials: SecretString.unwrap(this.parameters.credentials),
          keyFilename: this.parameters.keyFilename,
          projectId: this.parameters.projectId
        },
        this.parameters.endpoint
      );
    }
    return this._storage;
  }

  /**
   * Create a GCS client, unauthenticated when the service is configured so
   * @param auth - credentials and project of the client
   * @param apiEndpoint - endpoint of the client
   * @returns the GCS client
   */
  private createClient(
    auth: Pick<StorageOptions, "credentials" | "keyFilename" | "projectId">,
    apiEndpoint?: string
  ): GCS {
    if (!this.parameters.unauthenticated) {
      return new GCS({ ...auth, apiEndpoint });
    }
    const { credentials, keyFilename, projectId } = auth;
    return new GCS({
      apiEndpoint,
      projectId,
      authClient: new UnauthenticatedGoogleAuth({ credentials, keyFilename, projectId })
    });
  }

  /**
   * @override
   * @param info - the binary map
   * @returns the content stream
   */
  async _get(info: BinaryMap): Promise<Readable> {
    if (!info.hash) throw new WebdaError.BadRequest("Binary map has no hash");
    return this.getContent(this.getContentUrl(this._getKey(info.hash)));
  }

  /**
   * @override
   * @param map - the binary map
   * @param expires - expiration in seconds
   * @param _context - the operation context
   * @returns the signed url
   */
  getSignedUrlFromMap(map: BinaryMap, expires: number, _context: OperationContext): Promise<string> {
    if (!map.hash) throw new WebdaError.BadRequest("Binary map has no hash");
    return this.getSignedUrl({
      key: this._getKey(map.hash),
      expires,
      action: "read",
      // The stored content type and name were chosen by the uploader: always a download
      responseDisposition: attachmentDisposition(map.name || map.originalname),
      responseType: safeMediaType(map.mimetype)
    });
  }

  /**
   * Get content read stream from GCS
   * @param urlOrObject - gs:// or gcs:// URL or legacy StorageObject
   * @param options - range options
   * @returns Readable stream
   */
  async getContent(urlOrObject: string | StorageObject, options?: ContentGetOptions): Promise<Readable> {
    let targetBucket: string;
    let targetKey: string;
    let url: string;
    let selectedEndpoint: string | undefined;
    let selectedCredential: string | undefined;
    if (typeof urlOrObject === "string") {
      url = urlOrObject;
      const { bucket, key, endpoint, credential } = parseContentUrl(urlOrObject, this.parameters.bucket);
      targetBucket = bucket!;
      targetKey = key;
      selectedEndpoint = endpoint;
      selectedCredential = credential;
    } else {
      targetBucket = urlOrObject.bucket || this.parameters.bucket;
      targetKey = urlOrObject.key;
      url = `gs://${targetBucket}/${targetKey}`;
    }

    const file = this.getStorageBucket(targetBucket, selectedEndpoint, selectedCredential).file(targetKey);
    const [exists] = await file.exists();
    if (!exists) {
      throw new ContentNotFoundError(`Content not found: ${url}`);
    }

    const streamOpts: any = {};
    if (options?.range) {
      streamOpts.start = options.range.start;
      if (options.range.end !== undefined) {
        streamOpts.end = options.range.end;
      }
    }
    if (this.metrics && (this.metrics as any).download) {
      (this.metrics as any).download.inc();
    }
    return file.createReadStream(streamOpts);
  }

  /**
   * Put content to GCS
   * @param url - gs:// or gcs:// URL
   * @param body - Readable stream, Buffer, or string
   * @param options - write options
   * @returns ContentInfo
   */
  async putContent(url: string, body: ContentBody, options?: ContentPutOptions): Promise<ContentInfo> {
    const { bucket, key, endpoint, credential } = parseContentUrl(url, this.parameters.bucket);
    const targetBucket = bucket!;
    const file = this.getStorageBucket(targetBucket, endpoint, credential).file(key);

    if (options?.ifNotExists) {
      const [exists] = await file.exists();
      if (exists) {
        throw new ContentExistsError(`Content already exists: ${url}`);
      }
    }

    const contentType = options?.contentType || lookupMimeType(key);
    const readable = toReadable(body);
    const writeOpts: any = {
      contentType,
      resumable: options?.contentLength === undefined || options.contentLength > 8 * 1024 * 1024
    };
    if (options?.metadata) {
      writeOpts.metadata = { metadata: options.metadata };
    }
    if (options?.ifNotExists) {
      writeOpts.preconditionOpts = { ifGenerationMatch: 0 };
    }

    try {
      await pipeline(readable, file.createWriteStream(writeOpts));
      if (this.metrics && (this.metrics as any).upload) {
        (this.metrics as any).upload.inc();
      }
    } catch (err: any) {
      if (err?.code === 412 || err?.name === "PreconditionFailed") {
        throw new ContentExistsError(`Content already exists: ${url}`);
      }
      throw err;
    }

    const [metadata] = await file.getMetadata();
    return {
      url,
      size: Number(metadata.size),
      etag: metadata.etag,
      contentType: metadata.contentType || contentType,
      metadata: (metadata.metadata as Record<string, string>) || options?.metadata,
      lastModified: metadata.updated ? new Date(metadata.updated) : undefined
    };
  }

  /**
   * Head content metadata from GCS
   * @param url - gs:// or gcs:// URL
   * @returns ContentInfo or undefined if not found
   */
  async headContent(url: string): Promise<ContentInfo | undefined> {
    const { bucket, key, endpoint, credential } = parseContentUrl(url, this.parameters.bucket);
    const targetBucket = bucket!;
    const file = this.getStorageBucket(targetBucket, endpoint, credential).file(key);
    try {
      const [metadata] = await file.getMetadata();
      return {
        url,
        size: Number(metadata.size),
        etag: metadata.etag,
        contentType: metadata.contentType,
        metadata: metadata.metadata as Record<string, string>,
        lastModified: metadata.updated ? new Date(metadata.updated) : undefined
      };
    } catch (err: any) {
      if (err?.code === 404 || err?.status === 404 || err?.name === "NotFoundError") {
        return undefined;
      }
      throw err;
    }
  }

  /**
   * Delete content from GCS
   * @param url - gs:// or gcs:// URL
   */
  async deleteContent(url: string): Promise<void> {
    const { bucket, key, endpoint, credential } = parseContentUrl(url, this.parameters.bucket);
    const targetBucket = bucket!;
    try {
      await this.getStorageBucket(targetBucket, endpoint, credential).file(key).delete({ ignoreNotFound: true });
    } catch (err: any) {
      if (err?.code !== 404 && err?.status !== 404) {
        throw err;
      }
    }
  }

  /**
   * Upload a local file to GCS bucket destination
   * @deprecated Use {@link putContent} instead.
   * @param key - key to add to
   * @param body - content of the object, a string is a local file path
   * @param metadata - to put along the object
   * @param bucket - to use
   */
  async putObject(
    key: string,
    body: Readable | Buffer | string,
    metadata = {},
    bucket: string = this.parameters.bucket
  ): Promise<void> {
    const file = this.getStorageBucket(bucket).file(key);
    let contentType = "application/octet-stream";
    let stream: Readable;
    if (body instanceof Readable) {
      stream = body;
    } else if (body instanceof Buffer) {
      const bufferStream = new Stream.PassThrough();
      bufferStream.end(body);
      stream = bufferStream;
    } else {
      const detected = mime.lookup(String(body));
      contentType = typeof detected === "string" ? detected : "application/octet-stream";
      stream = createReadStream(body);
    }
    await pipeline(stream, file.createWriteStream({ contentType, resumable: false }));
    await file.setMetadata({ metadata: metadata });
  }

  /**
   * Strip trailing slashes from an endpoint URL in linear time
   * @param value - URL string
   * @returns URL string without trailing slashes
   */
  protected stripTrailingSlashes(value: string): string {
    let end = value.length;
    while (end > 0 && value.charCodeAt(end - 1) === 47) {
      end--;
    }
    return end === value.length ? value : value.slice(0, end);
  }

  /**
   * Return the Google Bucket directly
   *
   * @param bucket - name of the bucket default to the one predefined
   * @param endpoint - optional URL-selected API endpoint
   * @param credential - optional configured credential profile
   * @returns the bucket
   */
  getStorageBucket(bucket: string = this.parameters.bucket, endpoint?: string, credential?: string): Bucket {
    if (!endpoint && !credential) {
      return this.storage.bucket(bucket);
    }
    let normalizedEndpoint = endpoint;
    if (endpoint) {
      let parsed: URL;
      try {
        parsed = new URL(endpoint);
      } catch {
        throw new WebdaError.BadRequest("Invalid GCS content endpoint URL");
      }
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
        throw new WebdaError.BadRequest("Invalid GCS content endpoint URL");
      }
      normalizedEndpoint = this.stripTrailingSlashes(endpoint);
      const allowed = this.parameters.allowedEndpoints;
      const isAllowed =
        Array.isArray(allowed) &&
        allowed.some(entry => {
          const clean = this.stripTrailingSlashes(entry);
          if (clean === normalizedEndpoint) return true;
          try {
            return new URL(clean).origin === parsed.origin && parsed.pathname === "/";
          } catch {
            return false;
          }
        });
      if (!isAllowed) {
        throw new WebdaError.BadRequest("GCS content endpoint is not in allowedEndpoints");
      }
    }
    const cacheKey = JSON.stringify([normalizedEndpoint, credential]);
    let storage = this.contentClients.get(cacheKey);
    if (!storage) {
      let authOptions: Pick<StorageOptions, "credentials" | "keyFilename" | "projectId"> = {
        credentials: SecretString.unwrap(this.parameters.credentials),
        keyFilename: this.parameters.keyFilename,
        projectId: this.parameters.projectId
      };
      if (credential) {
        if (!Object.prototype.hasOwnProperty.call(this.parameters.credentialProfiles ?? {}, credential)) {
          throw new ContentCredentialNotFoundError(credential);
        }
        authOptions = SecretString.unwrap(this.parameters.credentialProfiles![credential]);
        authOptions.projectId ??= this.parameters.projectId;
      }
      storage = this.createClient(authOptions, normalizedEndpoint ?? this.parameters.endpoint);
      // The SDK gives STORAGE_EMULATOR_HOST priority for baseUrl even when
      // apiEndpoint is explicit. A URL-selected endpoint must win for this client.
      if (normalizedEndpoint) storage.baseUrl = `${normalizedEndpoint}/storage/v1`;
      // Cap cached clients so distinct combinations cannot grow memory unboundedly
      if (this.contentClients.size >= 32) {
        this.contentClients.delete(this.contentClients.keys().next().value!);
      }
      this.contentClients.set(cacheKey, storage);
    }
    return storage.bucket(bucket);
  }

  /**
   * Clean usage
   * @inheritdoc
   * @param hash - the binary hash
   * @param uuid - the object uuid
   * @param property - the object property: only the exact usage marker of (model, property, uuid) is removed (see
   * usageMarker)
   * @param model - the model identifier of the object
   */
  async _cleanUsage(hash: string, uuid: string, property: string, model: string) {
    if (!property || !model) {
      // A suffix match would remove the usages of other owners (`my_<uuid>`): the marker must be named exactly
      this.log("WARN", `Usage of ${uuid} on ${hash} not removed: no attribute or model given`);
      return;
    }
    const marker = this._getKey(hash, this.usageMarker(model, property, uuid));
    // The identifier was never encoded in a legacy name: one that would name a key outside of the hash is ignored
    const legacyName = this.legacyUsageMarker(property, uuid);
    const legacy = this.isKeySuffix(legacyName) ? this._getKey(hash, legacyName) : undefined;
    const files: File[] = (await this.getStorageBucket().getFiles({ prefix: this._getKey(hash, "") }))[0];
    const removed = new Set([marker]);
    // A legacy marker is shared by every model with this uuid and property: removed only when written for this model
    const legacyFile = files.find(f => f.name === legacy);
    if (legacyFile) {
      const [meta] = await legacyFile.getMetadata();
      if (meta?.metadata?.webdaModel === model) {
        removed.add(legacyFile.name);
      }
    }
    // The removal is a usage until the attribute is read: another removal does not delete the data meanwhile
    const removal = this.usageMarker("removal", property, randomUUID());
    await this.putMarker(hash, removal, model);
    let linked = true;
    try {
      await Promise.all(files.filter(f => removed.has(f.name)).map(f => f.delete({ ignoreNotFound: true })));
      linked = await this.isStoredLink(model, uuid, property, hash);
    } finally {
      if (linked) {
        await this.putMarker(hash, this.usageMarker(model, property, uuid), model);
      }
      await this.getStorageBucket().file(this._getKey(hash, removal)).delete({ ignoreNotFound: true });
    }
    if (!linked) {
      await this.deleteUnusedData(hash);
    }
  }

  /**
   * Delete the data of a hash when it has no usage marker
   *
   * The state of the data is read before the markers and is a condition of the deletion: an object that starts to use
   * the data writes its marker, then changes that state ({@link claimData}). Either its marker is seen here, or the
   * bucket refuses the deletion.
   * @param hash - the binary hash
   */
  protected async deleteUnusedData(hash: string): Promise<void> {
    const data = this.getStorageBucket().file(this._getKey(hash));
    try {
      const [{ generation, metageneration }] = await data.getMetadata();
      if ((await this.getUsageCount(hash)) > 0) {
        return;
      }
      await data.delete(<any>{ ifGenerationMatch: generation, ifMetagenerationMatch: metageneration });
    } catch (err: any) {
      // Already deleted, or used since its state was read
      if (err?.code !== 404 && err?.code !== 412) throw err;
    }
  }

  /**
   * Keep the data of a hash from a deletion that did not see the usage marker just written, see
   * {@link deleteUnusedData}
   * @param hash - the binary hash
   * @returns false when there is no data
   */
  protected async claimData(hash: string): Promise<boolean> {
    const data = this.getStorageBucket().file(this._getKey(hash));
    try {
      const [{ generation, metageneration }] = await data.getMetadata();
      await data.setMetadata(
        { metadata: { usedAt: new Date().toISOString() } },
        { ifGenerationMatch: generation, ifMetagenerationMatch: metageneration }
      );
    } catch (err: any) {
      if (err?.code === 404) return false;
      if (err?.code !== 412) throw err;
      // Changed since the marker was written: a deletion that did not see the marker is refused as well. Or deleted
      return (await data.exists())[0];
    }
    return true;
  }

  /**
   * Attach the data of a hash to an object: the usage marker first, then the data, then the attribute
   * @param object - the object to attach the binary to
   * @param property - the object property
   * @param info - the binary information
   * @param upload - store the data when it is missing
   * @returns false when the data is missing and there is no `upload`: nothing is attached
   */
  protected async attach(
    object: CoreModel,
    property: string,
    info: BinaryFileInfo,
    upload?: () => Promise<unknown>
  ): Promise<boolean> {
    const hash = info.hash!;
    const model = useModelId(object.constructor)!;
    const marker = this.usageMarker(model, property, object.getUUID());
    const claim = async () => {
      await this.putMarker(hash, marker, model);
      if (await this.claimData(hash)) return true;
      await upload?.();
      return upload !== undefined;
    };
    if (!(await claim())) {
      return false;
    }
    await this.uploadSuccess(<any>object, property, info);
    // The removal of a previous usage by the same attribute has the same marker
    const [marked] = await this.getStorageBucket().file(this._getKey(hash, marker)).exists();
    if (marked || (await claim())) {
      return true;
    }
    await this.unlink(<any>object, property, hash);
    return false;
  }

  /**
   * Get the number of objects using the binary
   * @inheritdoc
   * @param hash - the binary hash
   * @returns the number of objects using the binary
   */
  async getUsageCount(hash: string): Promise<number> {
    const [files] = await this.getStorageBucket().getFiles({
      prefix: this._getKey(hash, "")
    });
    return files.filter(n => !n.name.endsWith("/data")).length;
  }

  /**
   * Whether the content of a hash is in the bucket
   *
   * To attach it, ask once the usage marker is written: the content may have been removed until then.
   * @param hash - the hash
   * @returns true when it is there
   */
  protected async hasData(hash: string): Promise<boolean> {
    return (await this.getStorageBucket().file(this._getKey(hash)).exists())[0];
  }

  /**
   * Store operation
   * @inheritdoc
   * @param object - the object to attach the binary to
   * @param property - the object property
   * @param file - the binary to store
   */
  async store(object: CoreModel, property: string, file: BinaryFile): Promise<void> {
    this.checkMap(<any>object, property);
    // Computed from the bytes: a preset hash that does not match is rejected, the size is the one of the content
    await this.verifiedHashes(file);

    const hash = file.hash;
    if (!hash) throw new WebdaError.BadRequest("Binary file has no hash");
    await this.attach(object, property, file.toBinaryFileInfo(), async () =>
      this.putContent(this.getContentUrl(this._getKey(hash)), await file.get(), {
        metadata: {
          ...file.metadata,
          proof: file.challenge!
        },
        contentLength: file.size,
        contentType: file.mimetype
      })
    );
  }

  /**
   * Delete a file inside an existing bucket
   * @param params - the object to delete
   * @param params.bucket - the bucket, default to the one predefined
   * @param params.key - the object key
   */
  async deleteObject({ bucket, key }: StorageObject): Promise<void> {
    await this.getStorageBucket(bucket).file(key).delete();
    this.log("DEBUG", `gs://${bucket}/${key} deleted`);
  }

  /**
   * Move a file from one bucket to an other
   * @param source - the object to move
   * @param destination - the new location
   */
  async moveObject(source: StorageObject, destination: StorageObject): Promise<void> {
    const newFile = this.getStorageBucket(destination.bucket).file(destination.key);
    this.log(
      "DEBUG",
      `moveObject gs://${source.bucket}/${source.key} => gs://${destination.bucket}/${destination.key}`
    );
    await this.getStorageBucket(source.bucket).file(source.key).move(newFile);
  }

  /**
   * Get a signed url for the client to upload the binary directly to GCS
   * @param object - the object to attach the binary to
   * @param property - the object property
   * @param info - the binary information (hash, challenge), read from the context if not provided
   * @param context - the operation context
   * @returns the upload url, undefined if the binary is already uploaded
   */
  async putRedirectUrl(
    object: CoreModel,
    property: string,
    info?: BinaryFileInfo & { hash: string; challenge: string },
    context?: OperationContext<any>
  ): Promise<{ url: string; method: string; headers: { [key: string]: string } } | undefined> {
    if (!info && !context) throw new WebdaError.BadRequest("Upload information is required");
    const body = info ?? (await context!.getInput());
    if (!body.hash || !body.challenge) throw new WebdaError.BadRequest("Upload hash and challenge are required");
    checkHash(body.hash);
    this.checkMap(<any>object, property);
    const uuid = object.getUUID();
    const base64String = Buffer.from(body.hash, "hex").toString("base64");
    const params: SignedUrlParams = {
      bucket: this.parameters.bucket,
      key: this._getKey(body.hash, "data"),
      action: "write",
      contentType: "application/octet-stream",
      contentMd5: base64String,
      extensionHeaders: {
        "x-goog-meta-proof": body.challenge
      }
    };
    // Check whether the data already exists, and the proof its uploader stored with it (`proof` metadata; the
    // legacy `challenge` metadata, whose value every reader of the owner could see, is no proof)
    let data: any;
    let challenge: string | undefined;
    try {
      [data] = await this.getStorageBucket().file(params.key).getMetadata();
      const stored = data.metadata?.proof;
      challenge = stored === undefined || stored === null ? undefined : `${stored}`;
    } catch {
      // The data does not exist yet
    }
    const model = useModelId(object.constructor)!;
    // Attaching existing data needs the proof of possession: the matching challenge
    if (challenge !== undefined && challenge === body.challenge && this.isStoredHash(data, body.hash)) {
      if (!this.isStoredSizeAllowed(data)) {
        throw new WebdaError.BadRequest("File too big");
      }
      const attached = await this.attach(object, property, {
        hash: body.hash,
        // The size of the stored object, not the announced one
        size: Number(data.size ?? body.size),
        name: body.name,
        mimetype: body.mimetype || "application/octet-stream",
        metadata: body.metadata ?? {}
      });
      if (attached) {
        return;
      }
    }
    // A hash alone never attaches: the announced binary waits for its content, see completeUpload
    const { name, mimetype, size, metadata } = body;
    await this.getStorageBucket()
      .file(this.getPendingKey(model, property, uuid, body.hash))
      .save(JSON.stringify({ challenge: body.challenge, name, mimetype, size, metadata }), {
        contentType: "application/json",
        metadata: { metadata: { webdaModel: model } }
      });
    const url = await this.getSignedUrl(params);
    return {
      url,
      method: "PUT",
      headers: {
        "Content-MD5": base64String,
        "Content-Type": "application/octet-stream",
        "x-goog-meta-proof": body.challenge,
        Host: new URL(url).host
      }
    };
  }

  /**
   * Key of the upload an object attribute waits for: `<prefix>/_pending/<hash>/<usage marker>`, outside of the
   * folder of the hash so that it is never counted as a usage
   * @param model - the model identifier of the object
   * @param property - the binary attribute
   * @param uuid - the object uuid
   * @param hash - the announced hash
   * @returns the key
   */
  protected getPendingKey(model: string, property: string, uuid: string, hash: string): string {
    return [this.parameters.prefix, "_pending", hash, this.usageMarker(model, property, uuid)]
      .filter(part => part)
      .join("/");
  }

  /**
   * Whether the size the bucket reports for an object respects `maxUploadSize`
   * @param data - the metadata of the stored object
   * @param data.size - its size
   * @returns false when it is larger, or unknown while a limit is set
   */
  protected isStoredSizeAllowed(data: { size?: string | number }): boolean {
    const max = this.parameters.maxUploadSize;
    return max === undefined || Number(data.size) <= max;
  }

  /**
   * Whether the md5 the bucket reports for an object is the announced hash
   * @param data - the metadata of the object
   * @param data.md5Hash - its md5 in base64, absent on a composite object
   * @param hash - the announced hash
   * @returns false when it is the md5 of another content
   */
  protected isStoredHash(data: { md5Hash?: string }, hash: string): boolean {
    return data.md5Hash === undefined || data.md5Hash === Buffer.from(hash, "hex").toString("base64");
  }

  /**
   * Attach a direct upload once the client declares it finished
   *
   * The upload must have been announced for this object attribute (404 otherwise) and its content must be in the
   * bucket (412 otherwise, the client can retry). The content is attached only when it carries the proof announced
   * with it, has the announced hash and respects `maxUploadSize`: otherwise 400, and the announcement is forgotten. The
   * content stays in the bucket: another request may be attaching it.
   *
   * @override
   * @param object - the model owning the binary
   * @param property - the binary attribute
   * @param hash - the hash announced in the challenge
   */
  async completeUpload(object: CoreModelWithBinary, property: string, hash: string): Promise<void> {
    hash = normalizeHash(hash);
    // A linked content that is missing is repaired by the upload
    if (
      this.isLinked(object, property, hash, await this.getStoredValue(object, property)) &&
      (await this.hasData(hash))
    ) {
      return;
    }
    const model = useModelId(object.constructor)!;
    const marker = this.getStorageBucket().file(this.getPendingKey(model, property, object.getUUID(), hash));
    let pending: any;
    try {
      pending = JSON.parse(`${(await marker.download())[0]}`);
    } catch {
      throw new WebdaError.NotFound("No pending upload");
    }
    let data: any;
    try {
      [data] = await this.getStorageBucket().file(this._getKey(hash)).getMetadata();
    } catch {
      throw new WebdaError.PreconditionFailed("Upload not found");
    }
    const refuse = async (message: string) => {
      await marker.delete();
      throw new WebdaError.BadRequest(message);
    };
    if (typeof pending.challenge !== "string" || data.metadata?.proof !== pending.challenge) {
      // The stored content may be the upload of someone else: it is left as it is
      await refuse("Uploaded content does not match the challenge");
    }
    if (!this.isStoredHash(data, hash)) {
      await refuse("Uploaded content does not match the hash");
    }
    if (!this.isStoredSizeAllowed(data)) {
      await refuse("File too big");
    }
    const attached = await this.attach(<any>object, property, {
      hash,
      size: Number(data.size ?? pending.size),
      name: pending.name,
      mimetype: pending.mimetype || "application/octet-stream",
      metadata: pending.metadata ?? {}
    });
    if (!attached) {
      throw new WebdaError.PreconditionFailed("Upload not found");
    }
    await marker.delete();
  }

  /**
   * Retrieve one signed URL to download the file in parameter
   * @param params.bucket - the bucket, default to the one predefined
   * @param params.key - the object key
   * @param params.expires - expiration in seconds
   * @param params.action - the action allowed by the url
   * @param params - the object and signature options
   * @returns URL in order to download the file
   */
  async getSignedUrl({ bucket, key, expires = 3600, action = "read", ...params }: SignedUrlParams): Promise<string> {
    const options: GetSignedUrlConfig = {
      version: "v4",
      action,
      ...params,
      expires: Date.now() + expires * 1000
    };
    const [url] = await this.getStorageBucket(bucket).file(key).getSignedUrl(options);
    this.log("TRACE", `Signed a url for ${bucket}/${key}`);
    return url;
  }

  /**
   * Retrieve mandatory headers if needed by the cloud provider (ie. Azure)
   * Returns empty object if no headers are mandatory
   * @returns mandatory headers
   */
  getSignedUrlHeaders(): { [key: string]: string } {
    return {};
  }

  /**
   * Retrieve public URL of this object
   * @param params - the object
   * @param params.bucket - the bucket, default to the one predefined
   * @param params.key - the object key
   * @returns Public URL in order to download the file
   */
  async getPublicUrl({ bucket, key }: StorageObject): Promise<string> {
    return this.getStorageBucket(bucket).file(key).publicUrl();
  }

  /**
   * Fetch an object's metadata
   * @param params - the object
   * @param params.bucket - the bucket, default to the one predefined
   * @param params.key - the object key
   * @returns size and content type
   */
  async getMeta({ bucket, key }: StorageObject): Promise<StorageObjectMeta> {
    const [metadata] = await this.getStorageBucket(bucket).file(key).getMetadata();
    return {
      size: Number(metadata.size ?? 0),
      contentType: metadata.contentType ?? "application/octet-stream"
    };
  }

  /**
   * Get a bucket size with a prefix
   * @param bucket - the bucket, default to the one predefined
   * @param prefix - on the bucket
   * @param regex - to filter files
   * @returns the total size and count of files
   */
  async getBucketSize(bucket?: string, prefix?: string, regex?: RegExp) {
    let pageToken: string | undefined;
    const throttler = new Throttler();
    bucket ??= this.parameters.bucket;
    let size = 0;
    let count = 0;
    const dwl = (f: File) => {
      return async () => {
        try {
          const metadata = (await f.getMetadata())[0];
          size += Number.parseInt(String(metadata.size ?? "0"));
          count++;
        } catch {
          // Ignore files removed while computing
        }
      };
    };
    do {
      const [files, page] = await this.storage.bucket(bucket!).getFiles({ maxResults: 1000, pageToken, prefix });
      files.filter(f => (regex ? f.name.match(regex) : true)).forEach(f => throttler.queue(dwl(f)));
      await throttler.wait();
      pageToken = (<any>page)?.pageToken;
    } while (pageToken);
    return {
      size,
      count
    };
  }

  /**
   * Encode a usage marker part: injective and key-safe. Bytes outside `[A-Za-z0-9.:@-]` (so `_`, `/` and `~` too)
   * become `~XX`, so `_` only separates parts
   * @param part - the raw value
   * @returns the encoded part
   */
  protected encodeMarkerPart(part: string): string {
    return [...Buffer.from(`${part}`)]
      .map(b => {
        const c = String.fromCharCode(b);
        return /[A-Za-z0-9.:@-]/.test(c) ? c : `~${b.toString(16).toUpperCase().padStart(2, "0")}`;
      })
      .join("");
  }

  /**
   * Name of the usage marker of an object attribute: `@<model>_<attribute>_<uuid>`, each part encoded so that `_`
   * only separates parts (`@` is no identifier character: never a legacy name). The only place the name is built
   * @param model - the model identifier of the object
   * @param property - the binary attribute
   * @param uuid - the object uuid
   * @returns the marker name
   */
  protected usageMarker(model: string, property: string, uuid: string): string {
    return "@" + [model, property, uuid].map(p => this.encodeMarkerPart(p)).join("_");
  }

  /**
   * Name of the usage markers written before the model was part of the name: `<attribute>_<uuid>`, the model only in
   * the `webdaModel` metadata. Still counted as usages, removed only for their own model
   * @param property - the binary attribute
   * @param uuid - the object uuid
   * @returns the legacy marker name
   */
  protected legacyUsageMarker(property: string, uuid: string): string {
    return `${property}_${uuid}`;
  }

  /**
   * Add a usage marker for a binary
   * @param hash - the binary hash
   * @param uuid - the marker name (see usageMarker)
   * @param model - the model identifier of the object
   */
  async putMarker(hash: string, uuid: string, model: string) {
    await this.getStorageBucket()
      .file(this._getKey(hash, uuid))
      .save("", {
        metadata: {
          metadata: {
            webdaModel: model
          }
        }
      });
  }

  /**
   * Delete every object under the prefix, used by tests
   */
  async __clean(): Promise<void> {
    const [files] = await this.getStorageBucket().getFiles({ prefix: this.parameters.prefix });
    await Promise.all(files.map(f => f.delete()));
  }
}

export { Storage };
