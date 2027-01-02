import { Readable, Writable } from "stream";
import { FileSize } from "@webda/utils";
import type { Model, Storable } from "@webda/models";
import * as WebdaError from "../../errors/errors.js";
import { ServiceParameters } from "../serviceparameters.js";
import type { OperationContext } from "../../contexts/operationcontext.js";
import type { BinaryService } from "../binary.service.js";
import type { BinaryMap } from "./files.js";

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
 * Define the metadata for a Binary
 */
export type BinaryMetadata = any;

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
export function itemIndex(index: unknown, length: number): number {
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
export function checkUploadSize(service: { parameters?: { maxUploadSize?: number } }, body: { size?: number }) {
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
export function announcedMediaType(mimetype: any): string | undefined {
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
