import {
  BlobSASPermissions,
  BlobServiceClient,
  generateBlobSASQueryParameters,
  newPipeline,
  StorageSharedKeyCredential
} from "@azure/storage-blob";
import {
  attachmentDisposition,
  BinaryFile,
  BinaryFileInfo,
  BinaryMap,
  CloudBinary,
  CloudBinaryParameters,
  CoreModelWithBinary,
  OperationContext,
  safeMediaType,
  SecretString,
  useModelId,
  WebdaError,
  normalizeHashes,
  normalizeHash
} from "@webda/core";
import {
  ContentBody,
  ContentExistsError,
  ContentGetOptions,
  ContentInfo,
  ContentNotFoundError,
  ContentPutOptions,
  parseContentUrl,
  toReadable
} from "@webda/utils";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { posix } from "node:path";
import { AzureServiceParameters, getAzureCredential, loadAzureParameters } from "./azure-parameters.js";
import { AzureContributor, AzureDeployerInfo, AzureResourceContribution } from "./contributors.js";

/** Blob storage settings. Shared keys are optional; managed identity is preferred. */
export class AzureBlobBinaryParameters extends CloudBinaryParameters implements AzureServiceParameters {
  /**
   * Account
   */
  account?: string;
  /**
   * Connection string
   */
  connectionString?: string | SecretString;
  /**
   * Container
   */
  container!: string;
  /**
   * Endpoint
   */
  endpoint?: string;
  /**
   * Tenant ID
   */
  tenantId?: string;
  /**
   * Client ID
   */
  clientId?: string;
  /**
   * Client secret
   */
  clientSecret?: string | SecretString;
  /**
   * Subscription ID
   */
  subscriptionId?: string;
  /**
   * Create container
   */
  createContainer = false;
  /** Override the Blob API/SAS version for older Azurite installations. */
  serviceVersion?: string;
  /**
   * Pending timeout
   */
  pendingTimeout = 3600;

  /**
   * Perform load.
   * @override
   */
  load(params: any = {}): this {
    super.load(params);
    return loadAzureParameters(this);
  }
}

/**
 * Pending upload interface
 */
interface PendingUpload {
  /**
   * Info
   */
  info: BinaryFileInfo;
  /**
   * Staging key
   */
  stagingKey: string;
  /**
   * Created
   */
  created: number;
}

/** Blob-backed binaries with verified direct uploads and exact ownership markers.
 * @WebdaModda
 */
export class AzureBlobBinary extends CloudBinary<AzureBlobBinaryParameters> implements AzureContributor {
  /**
   * Parameters
   */
  static Parameters = AzureBlobBinaryParameters;
  /**
   * Schemes
   */
  readonly schemes = ["azure", "azblob"];
  /**
   * Client
   */
  protected client!: BlobServiceClient;

  /**
   * Perform init.
   * @override
   */
  async init(): Promise<this> {
    this.parameters.with(params => {
      this.client = this.createClient(params);
    });
    const p = this.parameters;
    if (p.createContainer) await this.client.getContainerClient(p.container).createIfNotExists();
    await super.init();
    return this;
  }

  /**
   * Construct the Blob SDK client without performing network I/O.
   * @param p - Raw configuration parameters
   * @returns The client
   */
  protected createClient(p: AzureBlobBinaryParameters): BlobServiceClient {
    let client: BlobServiceClient;
    if (p.connectionString !== undefined) {
      client = BlobServiceClient.fromConnectionString(SecretString.from(p.connectionString, "connectionString"));
      if (p.endpoint) client = new BlobServiceClient(p.endpoint, client.credential);
    } else {
      if (!p.account) throw new WebdaError.BadRequest("Azure Blob storage requires account or connectionString");
      client = new BlobServiceClient(p.endpoint ?? `https://${p.account}.blob.core.windows.net`, getAzureCredential(p));
    }
    const { serviceVersion } = p;
    if (serviceVersion) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceVersion))
        throw new WebdaError.BadRequest("Invalid Azure Blob serviceVersion");
      const pipeline = newPipeline(client.credential);
      pipeline.factories.push({
        /**
         * Create operation
         * @param next - the next
         * @returns the result
         */
        create(next) {
          return {
            /**
             * Send request
             * @param request - the request
             * @returns the result
             */
            sendRequest(request) {
              request.headers.set("x-ms-version", serviceVersion);
              return next.sendRequest(request);
            }
          };
        }
      });
      client = new BlobServiceClient(client.url, pipeline);
    }
    return client;
  }

  /**
   * Perform get content bucket.
   * @override
   */
  getContentBucket(): string {
    return this.parameters.container;
  }

  /**
   * Resolve a content URL to a configured Blob SDK client.
   * @param url - Content URL
   * @returns The blob result
   */
  protected blob(url: string) {
    const target = parseContentUrl(url, this.parameters.container);
    // A content URL cannot redirect this client's credentials to another endpoint.
    if (target.endpoint || target.credential)
      throw new WebdaError.BadRequest("Use configured Azure Blob endpoint and credentials");
    return this.client.getContainerClient(target.bucket ?? this.parameters.container).getBlockBlobClient(target.key);
  }

  /**
   * Perform get content.
   * @override
   */
  async getContent(url: string, options?: ContentGetOptions): Promise<Readable> {
    try {
      const range = options?.range;
      const response = await this.blob(url).download(
        range?.start,
        range?.end === undefined ? undefined : range.end - (range?.start ?? 0) + 1
      );
      return response.readableStreamBody as Readable;
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) throw new ContentNotFoundError(url);
      throw error;
    }
  }

  /**
   * Perform put content.
   * @override
   */
  async putContent(url: string, body: ContentBody, options?: ContentPutOptions): Promise<ContentInfo> {
    try {
      const result = await this.blob(url).uploadStream(toReadable(body), undefined, undefined, {
        blobHTTPHeaders: { blobContentType: options?.contentType ?? "application/octet-stream" },
        metadata: options?.metadata,
        conditions: options?.ifNotExists ? { ifNoneMatch: "*" } : undefined
      });
      return {
        url,
        size: options?.contentLength,
        etag: result.etag,
        contentType: options?.contentType,
        metadata: options?.metadata,
        lastModified: result.lastModified
      };
    } catch (error) {
      if (options?.ifNotExists && [409, 412].includes((error as { statusCode: number }).statusCode))
        throw new ContentExistsError(url);
      throw error;
    }
  }

  /**
   * Perform head content.
   * @override
   */
  async headContent(url: string): Promise<ContentInfo | undefined> {
    try {
      const info = await this.blob(url).getProperties();
      return {
        url,
        size: info.contentLength,
        contentType: info.contentType,
        etag: info.etag,
        metadata: info.metadata,
        lastModified: info.lastModified
      };
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return undefined;
      throw error;
    }
  }

  /**
   * Perform delete content.
   * @override
   */
  async deleteContent(url: string): Promise<void> {
    await this.blob(url).deleteIfExists();
  }

  /**
   * Perform _get.
   * @override
   */
  async _get(info: BinaryMap): Promise<Readable> {
    this.checkHash(info.hash);
    return this.getContent(this.getContentUrl(this._getKey(info.hash)));
  }

  /**
   * Perform get signed url from map.
   * @override
   */
  async getSignedUrlFromMap(map: BinaryMap, expires: number, _context: OperationContext): Promise<string> {
    this.checkHash(map.hash);
    // The stored content type and name were chosen by the uploader: always a download
    return this.getSignedUrl(this._getKey(map.hash), "r", expires, {
      contentDisposition: attachmentDisposition(map.name || map.originalname),
      contentType: safeMediaType(map.mimetype)
    });
  }

  /**
   * Issue narrowly scoped SAS credentials. Direct uploads only create isolated staging blobs.
   * @param key - Object key within the container
   * @param permissions - Permissions granted by the SAS
   * @param expires - SAS lifetime in seconds
   * @param response - Response headers set by the storage on a download, signed with the URL
   * @param response.contentDisposition - Content-Disposition header
   * @param response.contentType - Content-Type header
   * @returns The signed url result
   */
  async getSignedUrl(
    key: string,
    permissions: "r" | "c" = "r",
    expires = this.parameters.urlExpiry,
    response: { contentDisposition?: string; contentType?: string } = {}
  ): Promise<string> {
    if (!Number.isFinite(expires) || expires <= 0 || expires > 7 * 86400 - 600)
      throw new WebdaError.BadRequest("SAS expiry must be positive and less than seven days");
    const startsOn = new Date(Date.now() - 300000),
      expiresOn = new Date(Date.now() + expires * 1000);
    const values = {
      ...response,
      containerName: this.parameters.container,
      blobName: key,
      permissions: BlobSASPermissions.parse(permissions),
      startsOn,
      expiresOn,
      version: this.parameters.serviceVersion
    };
    const credential = this.client.credential;
    const sas =
      credential instanceof StorageSharedKeyCredential
        ? generateBlobSASQueryParameters(values, credential)
        : generateBlobSASQueryParameters(
            values,
            await this.client.getUserDelegationKey(startsOn, expiresOn),
            this.client.accountName
          );
    return `${this.client.getContainerClient(this.parameters.container).getBlobClient(key).url}?${sas.toString()}`;
  }

  /**
   * Validate a hash before using it in a storage key.
   * @param hash - Normalized content hash
   * @returns The check hash result
   */
  protected checkHash(hash?: string): asserts hash is string {
    if (!hash || !/^[0-9a-f]{32}$/.test(hash)) throw new WebdaError.BadRequest("Invalid binary hash");
  }

  /**
   * Build an injective ownership marker from the model, attribute and key.
   * @param model - Model class or model identifier
   * @param property - Binary or model attribute
   * @param uuid - Owner primary key
   * @returns The marker result
   */
  protected marker(model: string, property: string, uuid: string): string {
    return (
      "@" +
      [model, property, uuid]
        .map(part =>
          [...Buffer.from(part)]
            .map(byte => {
              const character = String.fromCharCode(byte);
              return /[A-Za-z0-9.:@-]/.test(character)
                ? character
                : `~${byte.toString(16).toUpperCase().padStart(2, "0")}`;
            })
            .join("")
        )
        .join("_")
    );
  }

  /**
   * Build the private pending-upload record key.
   * @param object - Model owning the binary
   * @param property - Binary or model attribute
   * @param hash - Normalized content hash
   * @returns The pending key result
   */
  protected pendingKey(object: CoreModelWithBinary, property: string, hash: string): string {
    return posix.join(
      this.parameters.prefix ?? "",
      "_pending",
      hash,
      this.marker(useModelId(object.constructor)!, property, object.getUUID())
    );
  }

  /**
   * Attach a verified content to its owner: the ownership marker first, then the content, then the attribute.
   * @param object - Model owning the binary
   * @param property - Binary or model attribute
   * @param info - Binary metadata or increment specification
   * @param upload - Store the content when it is missing, a content stored meanwhile is not an error
   * @returns false when the content is missing and there is no `upload`: nothing is attached
   */
  protected async attach(
    object: CoreModelWithBinary,
    property: string,
    info: BinaryFileInfo,
    upload?: () => Promise<void>
  ): Promise<boolean> {
    const model = useModelId(object.constructor)!;
    const marker = this.getContentUrl(this._getKey(info.hash!, this.marker(model, property, object.getUUID())));
    const claim = async () => {
      await this.putContent(marker, "", { metadata: { webdamodel: model } });
      while (!(await this.claimContent(info.hash!))) {
        if (!upload) return false;
        await upload();
      }
      return true;
    };
    if (!(await claim())) return false;
    await this.uploadSuccess(object, property, info);
    // The removal of a previous usage by the same attribute has the same marker
    if ((await this.headContent(marker)) || (await claim())) return true;
    await this.unlink(object, property, info.hash!);
    return false;
  }

  /**
   * Keep the content of a hash from a deletion that did not see the marker just written, see
   * {@link deleteUnusedContent}.
   * @param hash - Hexadecimal content hash
   * @returns false when there is no content
   */
  protected async claimContent(hash: string): Promise<boolean> {
    const url = this.getContentUrl(this._getKey(hash));
    const content = await this.headContent(url);
    if (!content) return false;
    try {
      await this.blob(url).setMetadata(
        { ...content.metadata, webdaused: `${Date.now()}` },
        { conditions: { ifMatch: content.etag } }
      );
    } catch (error) {
      const { statusCode } = error as { statusCode?: number };
      if (statusCode === 404) return false;
      if (statusCode !== 412) throw error;
      // Changed since the marker was written: a deletion that did not see the marker is refused as well. Or deleted
      return (await this.headContent(url)) !== undefined;
    }
    return true;
  }

  /**
   * Delete the content of a hash when it has no ownership marker.
   *
   * The ETag of the content is read before the markers and is a condition of the deletion: an object that starts to use
   * the content writes its marker, then changes that ETag. Either its marker is seen here, or the deletion is refused.
   * @param hash - Hexadecimal content hash
   */
  protected async deleteUnusedContent(hash: string): Promise<void> {
    const url = this.getContentUrl(this._getKey(hash));
    const content = await this.headContent(url);
    if (!content || (await this.getUsageCount(hash)) > 0) return;
    try {
      await this.blob(url).delete({ conditions: { ifMatch: content.etag } });
    } catch (error) {
      if (![404, 412].includes((error as { statusCode: number }).statusCode)) throw error;
    }
  }

  /**
   * Perform store.
   * @override
   */
  async store(object: CoreModelWithBinary, property: string, file: BinaryFile): Promise<void> {
    this.checkMap(object, property);
    const computed = await this.verifiedHashes(file);
    const url = this.getContentUrl(this._getKey(computed.hash));
    const upload = async () => {
      try {
        await this.putContent(url, await file.get(), {
          ifNotExists: true,
          metadata: { ...file.metadata, webdaproof: computed.challenge },
          contentType: file.mimetype,
          contentLength: file.size
        });
      } catch (error) {
        if (!(error instanceof ContentExistsError)) throw error;
      }
    };
    await upload();
    const stored = await this.headContent(url);
    // Removed since the upload when missing: it is stored again once the marker is written
    if (stored && stored.metadata?.webdaproof !== computed.challenge)
      throw new WebdaError.Conflict("Stored binary proof does not match");
    await this.attach(object, property, { ...file.toBinaryFileInfo(), size: stored?.size ?? file.size }, upload);
  }

  /**
   * Perform put redirect url.
   * @override
   */
  async putRedirectUrl(
    object: CoreModelWithBinary,
    property: string,
    info?: BinaryFileInfo,
    context?: OperationContext<BinaryFileInfo>
  ) {
    info = normalizeHashes(info ?? (await context?.getInput()));
    this.checkHash(info?.hash);
    if (!info?.challenge || !/^[0-9a-f]{32}$/.test(info.challenge))
      throw new WebdaError.BadRequest("Upload challenge is required");
    this.checkMap(object, property);
    const stored = await this.headContent(this.getContentUrl(this._getKey(info.hash)));
    if (stored?.metadata?.webdaproof === info.challenge) {
      if (this.parameters.maxUploadSize !== undefined && stored.size! > this.parameters.maxUploadSize)
        throw new WebdaError.BadRequest("File too big");
      if (await this.attach(object, property, { ...info, size: stored.size! })) return undefined;
    }
    const stagingKey = posix.join(this.parameters.prefix ?? "", "_staging", randomUUID());
    const pending: PendingUpload = { info, stagingKey, created: Date.now() };
    await this.putContent(this.getContentUrl(this.pendingKey(object, property, info.hash)), JSON.stringify(pending), {
      contentType: "application/json"
    });
    return {
      url: await this.getSignedUrl(stagingKey, "c"),
      method: "PUT",
      headers: {
        "x-ms-blob-type": "BlockBlob",
        "Content-Type": "application/octet-stream",
        "Content-MD5": Buffer.from(info.hash, "hex").toString("base64")
      }
    };
  }

  /**
   * Verify the bytes before copying them to the content hash and attaching them to the owner.
   * @override
   */
  async completeUpload(object: CoreModelWithBinary, property: string, hash: string): Promise<void> {
    hash = normalizeHash(hash);
    this.checkHash(hash);
    this.checkMap(object, property);
    // A linked content that is missing is repaired by the upload
    if (
      this.isLinked(object, property, hash, await this.getStoredValue(object, property)) &&
      (await this.headContent(this.getContentUrl(this._getKey(hash))))
    )
      return;
    const pendingUrl = this.getContentUrl(this.pendingKey(object, property, hash));
    const pendingBlob = this.blob(pendingUrl);
    let response;
    try {
      response = await pendingBlob.download();
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) throw new WebdaError.NotFound("No pending upload");
      throw error;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of response.readableStreamBody as Readable) chunks.push(Buffer.from(chunk));
    const pending: PendingUpload = JSON.parse(Buffer.concat(chunks).toString());
    if (Date.now() - pending.created > this.parameters.pendingTimeout * 1000)
      throw new WebdaError.PreconditionFailed("Pending upload expired");
    const stagingUrl = this.getContentUrl(pending.stagingKey);
    const head = await this.headContent(stagingUrl);
    if (!head) throw new WebdaError.PreconditionFailed("Upload not found");
    const max = this.parameters.maxUploadSize;
    if ((pending.info.size !== undefined && pending.info.size !== head.size) || (max !== undefined && head.size! > max))
      throw new WebdaError.BadRequest("Uploaded size does not match");
    const md5 = createHash("md5"),
      proof = createHash("md5").update("WEBDA");
    const stagingBlob = this.blob(stagingUrl);
    const read = async () =>
      (await stagingBlob.download(0, undefined, { conditions: { ifMatch: head.etag } })).readableStreamBody as Readable;
    for await (const chunk of await read()) {
      md5.update(chunk);
      proof.update(chunk);
    }
    const challenge = proof.digest("hex");
    if (md5.digest("hex") !== hash || challenge !== pending.info.challenge)
      throw new WebdaError.BadRequest("Uploaded content does not match the challenge");
    const url = this.getContentUrl(this._getKey(hash));
    const upload = async () => {
      try {
        await this.putContent(url, await read(), {
          ifNotExists: true,
          metadata: { ...pending.info.metadata, webdaproof: challenge },
          contentType: pending.info.mimetype,
          contentLength: head.size
        });
      } catch (error) {
        if (!(error instanceof ContentExistsError)) throw error;
      }
    };
    await upload();
    const stored = await this.headContent(url);
    if (stored && stored.metadata?.webdaproof !== challenge)
      throw new WebdaError.Conflict("Stored binary proof does not match");
    await this.attach(object, property, { ...pending.info, hash, size: head.size! }, upload);
    await pendingBlob.delete({ conditions: { ifMatch: response.etag } });
    await this.deleteContent(stagingUrl);
  }

  /**
   * Perform get usage count.
   * @override
   */
  async getUsageCount(hash: string): Promise<number> {
    let count = 0;
    for await (const blob of this.client
      .getContainerClient(this.parameters.container)
      .listBlobsFlat({ prefix: this._getKey(hash, "") + "/" })) {
      if (blob.name !== this._getKey(hash)) count++;
    }
    return count;
  }

  /**
   * Perform _clean usage.
   * @override
   */
  async _cleanUsage(hash: string, uuid: string, attribute: string, model: string): Promise<void> {
    if (!attribute || !model) return;
    const url = (marker: string) => this.getContentUrl(this._getKey(hash, marker));
    const marker = url(this.marker(model, attribute, uuid));
    // The removal is a usage until the attribute is read: another removal does not delete the content meanwhile
    const removal = url(this.marker("removal", attribute, randomUUID()));
    await this.putContent(removal, "");
    let linked = true;
    try {
      await this.deleteContent(marker);
      linked = await this.isStoredLink(model, uuid, attribute, hash);
    } finally {
      if (linked) await this.putContent(marker, "", { metadata: { webdamodel: model } });
      await this.deleteContent(removal);
    }
    if (!linked) await this.deleteUnusedContent(hash);
  }

  /**
   * Describe the Azure resources and identity permissions required by this service.
   * @param deployer - Deployment scope and identity helpers
   * @returns The azure resources result
   */
  getAzureResources(deployer: AzureDeployerInfo): AzureResourceContribution {
    if (!this.parameters.account) return {};
    const name = `${this.parameters.account}/default/${this.parameters.container}`;
    const scope = `/subscriptions/${deployer.resources.subscriptionId}/resourceGroups/${deployer.resources.resourceGroup}/providers/Microsoft.Storage/storageAccounts/${this.parameters.account}/blobServices/default/containers/${this.parameters.container}`;
    return {
      resources: [
        {
          type: "Microsoft.Storage/storageAccounts/blobServices/containers",
          apiVersion: "2023-05-01",
          name,
          properties: { publicAccess: "None" }
        }
      ],
      roleAssignments: [
        {
          scope,
          roleDefinitionId: `/subscriptions/${deployer.resources.subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/ba92f5b4-2d11-453d-a403-e96b0029c9fe`
        },
        {
          scope: scope.split("/blobServices/")[0],
          roleDefinitionId: `/subscriptions/${deployer.resources.subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/db58b8e5-c6ad-4a2a-8342-4190687cbf4a`
        }
      ],
      env: { AZURE_STORAGE_ACCOUNT: this.parameters.account }
    };
  }
}
