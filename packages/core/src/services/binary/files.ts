import * as crypto from "crypto";
import * as fs from "fs";
import * as mime from "mime-types";
import * as path from "path";
import { Readable } from "stream";
import { NotEnumerable, streamToBuffer } from "@webda/utils";
import { type Model, WEBDA_STORAGE } from "@webda/models";
import type { BinaryFileInfo, StoredBinaryInfo } from "./helpers.js";
import type { BinaryService } from "../binary.service.js";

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
    return streamToBuffer(await this.get());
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
