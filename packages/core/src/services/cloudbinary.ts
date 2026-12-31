import { posix } from "path";
import type { Storable } from "@webda/models";
import { useModelId } from "../application/hooks.js";
import { Readable } from "node:stream";
import { OperationContext } from "../contexts/operationcontext.js";
import { BinaryMap, CoreModelWithBinary, BinaryParameters, BinaryService, checkHash } from "./binary.service.js";
import * as WebdaError from "../errors/errors.js";
import {
  ContentStorage,
  ContentStorages,
  type ContentBody,
  type ContentPutOptions,
  type ContentGetOptions,
  type ContentInfo
} from "@webda/utils";

/**
 * Default binary parameters
 */
export class CloudBinaryParameters extends BinaryParameters {
  /**
   * Prefix
   * @default ""
   */
  prefix?: string;
  /**
   * Content storage
   */
  contentStorage?: {
    register?: boolean;
    default?: boolean;
  } = { register: true, default: false };

  /**
   * Load parameters with an empty prefix default
   * @param params - the service parameters
   * @returns this for chaining
   */
  load(params: any): this {
    super.load(params);
    this.contentStorage = {
      register: params?.contentStorage?.register ?? true,
      default: params?.contentStorage?.default ?? false
    };
    return this;
  }
}

/**
 * CloudBinary abstraction
 */
export abstract class CloudBinary<T extends CloudBinaryParameters = CloudBinaryParameters>
  extends BinaryService<T>
  implements ContentStorage
{
  /**
   * Schemes handled, without ':' e.g. ["s3"], ["gs", "gcs"]
   */
  abstract readonly schemes: string[];

  /**
   * Get content read stream
   */
  abstract getContent(url: string, options?: ContentGetOptions): Promise<Readable>;

  /**
   * Put content stream, buffer or string
   */
  abstract putContent(url: string, body: ContentBody, options?: ContentPutOptions): Promise<ContentInfo>;

  /**
   * Head content metadata
   */
  headContent?(url: string): Promise<ContentInfo | undefined>;

  /**
   * Delete content
   */
  deleteContent?(url: string): Promise<void>;

  /**
   * Get bucket to register in ContentStorages
   * @returns bucket name or undefined
   */
  getContentBucket(): string | undefined {
    return (this.parameters as any).bucket;
  }

  /**
   * Build <scheme>://<bucket>/<key>
   * @param key - object key
   * @returns content URL
   */
  protected getContentUrl(key: string): string {
    const scheme = this.schemes[0] || "s3";
    const bucket = this.getContentBucket();
    const cleanKey = key.replace(/^\/+/, "");
    return bucket ? `${scheme}://${bucket}/${cleanKey}` : `${scheme}:/${cleanKey}`;
  }

  /**
   * @override
   */
  async init(): Promise<this> {
    await super.init();
    if (this.parameters.contentStorage?.register !== false) {
      ContentStorages.register(this, {
        bucket: this.getContentBucket(),
        default: this.parameters.contentStorage?.default
      });
    }
    return this;
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    ContentStorages.unregister(this);
    await super.stop();
  }

  /**
   * Get a UrlFromObject
   *
   * @param binaryMap - the binary map definition
   * @param context - the execution context
   * @param expires - the expiration time
   * @returns the signed URL, or null to stream the content instead
   */
  async getRedirectUrlFromObject(
    binaryMap: BinaryMap,
    context: OperationContext,
    expires: number = this.parameters.urlExpiry
  ): Promise<null | string> {
    return this.getSignedUrlFromMap(binaryMap, expires, context);
  }

  /**
   * Whether a name can follow `<prefix>/<hash>/` in a key: a string without `.` or `..` segment, which would name
   * an object outside of the hash once the key is normalised
   * @param suffix - the name, possibly built from an object identifier
   * @returns true if the key stays under the hash
   */
  protected isKeySuffix(suffix: unknown): suffix is string {
    return typeof suffix === "string" && !suffix.split("/").some(segment => segment === "." || segment === "..");
  }

  /**
   * Return the object key of a hash: `<prefix>/<hash>/<suffix>`
   *
   * Every key of a content is built here, so this is where the hash is validated and where a suffix that would
   * leave `<prefix>/<hash>/` once normalised (a `.` or `..` segment) is refused
   * @param hash - the hash value
   * @param suffix - the suffix to append
   * @returns the result string
   */
  _getKey(hash: string, suffix: string = "data"): string {
    checkHash(hash);
    if (!this.isKeySuffix(suffix)) {
      throw new WebdaError.BadRequest("Invalid binary key");
    }
    // Object storage keys always use "/", whatever the platform
    return posix.join(this.parameters.prefix || "", hash, suffix);
  }

  /**
   * @override
   */
  async delete(object: Storable, property: string, index?: number): Promise<void> {
    const model = object as CoreModelWithBinary;
    const raw = model[property];
    const hash = index !== undefined && Array.isArray(raw) ? raw[index].hash : (raw as BinaryMap).hash;
    await this.deleteSuccess(model, property, index);
    await this._cleanUsage(hash!, model.getUUID(), property, useModelId(model.constructor)!);
  }

  /**
   * @override
   */
  async cascadeDelete(info: BinaryMap, uuid: string, attribute: string, model: string): Promise<void> {
    try {
      await this._cleanUsage(info.hash!, uuid, attribute, model);
    } catch (err) {
      this.log("WARN", "Cascade delete failed", err);
    }
  }

  /**
   * Remove the usage marker of an object attribute for a hash, then the data when nothing uses it anymore
   *
   * Only the exact marker written for (model, attribute, uuid) is removed, never the usages of other objects sharing
   * the deduplicated data (a uuid ending with `_<uuid>`, another attribute or model). Without the attribute the
   * marker is unknown: implementations remove nothing
   * @param hash - the binary hash
   * @param uuid - the object uuid
   * @param attribute - the binary attribute
   * @param model - the model identifier of the object
   */
  abstract _cleanUsage(hash: string, uuid: string, attribute: string, model: string): Promise<void>;

  /**
   * Retrieve one signed URL to download the file in parameter
   * @param {GetSignedUrlParams} params
   * @returns {string} URL in order to download the file
   */
  abstract getSignedUrlFromMap(map: BinaryMap, expires: number, context: OperationContext): Promise<string>;
}
