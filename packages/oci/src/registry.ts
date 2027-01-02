import {
  checkOutboundPolicy,
  checkOutboundUrl,
  isOutboundAddressAllowed,
  normalizeOutboundHost,
  normalizeOutboundUrl,
  WebdaError
} from "@webda/core";
import { useLog } from "@webda/workout";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { type AuthChallenge, parseAuthChallenge, type PlainRegistryCredentials } from "./auth.js";
import { MANIFEST_ACCEPT, sha256 } from "./oci.js";
import { getProxy, pinnedFetch, type PinnedRoute } from "./pinned.js";
import { getRegistryApiHost } from "./reference.js";

/**
 * Options of a {@link RegistryClient}
 */
export interface RegistryClientOptions {
  /**
   * Credentials, anonymous when undefined
   */
  credentials?: PlainRegistryCredentials;
  /**
   * Use plain http: default for `localhost` and `127.0.0.1`
   */
  insecure?: boolean;
  /**
   * Hosts, other than the registry, that a redirection, a token service or an upload location may name: an exact
   * name, or `*.example.com` for the sub-domains of a name
   *
   * Any host with a public address is accepted when it is not set.
   */
  allowedHosts?: string[];
  /**
   * Networks those hosts may be in on top of the public addresses, in CIDR notation: `10.0.0.0/8`
   *
   * The registry itself is reached wherever it is; a host it names is refused on a loopback, link-local or
   * private address unless a network listed here contains it.
   */
  allowedNetworks?: string[];
  /**
   * fetch implementation, for tests
   */
  fetch?: typeof fetch;
  /**
   * Name resolver, for tests
   */
  lookup?: (host: string) => Promise<string[]>;
}

/**
 * Redirections followed for one request
 */
const MAX_REDIRECTIONS = 5;

/**
 * A manifest or index fetched from a registry
 */
export interface FetchedManifest {
  /**
   * Media type from the document or the response
   */
  mediaType: string;
  /**
   * Digest of the exact bytes
   */
  digest: string;
  /**
   * The exact bytes, needed to keep the digest
   */
  bytes: Buffer;
  /**
   * The parsed document
   */
  json: any;
}

/**
 * Error returned by a registry
 */
export class RegistryError extends Error {
  /**
   * Create a new RegistryError instance
   * @param message - the message
   * @param status - HTTP status
   */
  constructor(
    message: string,
    public readonly status: number
  ) {
    super(message);
  }
}

/**
 * Resolve a host name
 * @param host - the host
 * @returns every address it resolves to
 */
async function resolveHost(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map(entry => entry.address);
}

/**
 * Client of the OCI distribution API (`/v2/`) for one registry
 *
 * Handles the registry token authentication: a request without token gets a 401 with a
 * `WWW-Authenticate` challenge, the client then asks the token service for the needed scopes
 * and retries. Tokens are cached per scope.
 */
export class RegistryClient {
  /**
   * Base URL of the API
   */
  readonly baseUrl: string;
  /**
   * Tokens per scope
   */
  protected tokens = new Map<string, string>();
  /**
   * Last challenge, to request tokens without a failing request first
   */
  protected challenge?: AuthChallenge;
  /**
   * fetch implementation
   */
  protected fetch: typeof fetch;

  /**
   * Create a new RegistryClient instance
   * @param registry - registry from the image reference
   * @param options - the options
   */
  constructor(
    public readonly registry: string,
    protected options: RegistryClientOptions = {}
  ) {
    checkOutboundPolicy({ allowedNetworks: options.allowedNetworks });
    const host = getRegistryApiHost(registry);
    const insecure = options.insecure ?? /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
    this.baseUrl = normalizeOutboundUrl(`${insecure ? "http" : "https"}://${host}`).origin;
    this.fetch = options.fetch ?? fetch;
  }

  /**
   * Refuse an address named by the registry that the client must not contact
   *
   * The registry is trusted by configuration, at its own origin only. Any other address it names (the target of a
   * redirection, its token service, an upload location) must use https, or http when the registry itself does,
   * carry no credentials, be one of `allowedHosts` when the list is set, and resolve only to public addresses or
   * to `allowedNetworks`.
   * @param url - the address, normalised ({@link normalizeOutboundUrl}): every decision and the connection use it
   * @param what - what names it, for the error
   * @returns the addresses that were checked, the only ones to connect to, or the proxy of the process, which
   * resolves the name itself; undefined for the registry and for an address
   * @throws RegistryError when the address is refused
   */
  protected async checkTarget(url: URL, what: string): Promise<PinnedRoute | undefined> {
    const base = new URL(this.baseUrl);
    if (url.origin === base.origin) {
      return undefined;
    }
    const { allowedHosts, allowedNetworks } = this.options;
    try {
      checkOutboundUrl(url, {
        protocols: base.protocol === "http:" ? ["http:", "https:"] : ["https:"],
        allowedHosts,
        allowedNetworks
      });
      const host = normalizeOutboundHost(url.hostname);
      if (isIP(host)) {
        return undefined;
      }
      // `localhost` is this machine, not the one of the proxy
      const proxy = /(^|\.)localhost$/.test(host) ? undefined : getProxy(url);
      if (proxy) {
        return { proxy };
      }
      const addresses = await (this.options.lookup ?? resolveHost)(host);
      const refused = addresses.find(address => !isOutboundAddressAllowed(address, allowedNetworks));
      if (refused !== undefined || !addresses.length) {
        useLog("DEBUG", `Registry ${this.registry}: host '${host}' resolves to ${refused ?? "no address"}`);
        throw new WebdaError.CodeError(
          "OCI_ERROR",
          `Host '${host}' resolves to an address that is not allowed (see allowedRegistryNetworks and allowedRegistryHosts)`
        );
      }
      return addresses;
    } catch (err: any) {
      throw new RegistryError(`Registry ${this.registry} names a ${what} that is refused: ${err.message}`, 502);
    }
  }

  /**
   * Send a request to the registry or to an address it names
   *
   * A redirection of a `GET` or a `HEAD` is followed, at most {@link MAX_REDIRECTIONS} times, to an address
   * {@link checkTarget} accepts. A redirection of another method is returned as it is.
   *
   * @param method - HTTP method
   * @param url - the address
   * @param what - what names the address, for the error
   * @param headers - headers for the origin a request goes to: credentials belong to one origin only
   * @param body - content of the request
   * @returns the response, and the origin it comes from
   */
  protected async send(
    method: string,
    url: URL,
    what: string,
    headers: (origin: string) => Record<string, string>,
    body?: string | Buffer | Readable
  ): Promise<{ response: Response; origin: string }> {
    url = normalizeOutboundUrl(url);
    let route = await this.checkTarget(url, what);
    for (let redirections = 0; ;) {
      const init = { method, headers: headers(url.origin), body };
      const response =
        route && !this.options.fetch
          ? await pinnedFetch(url, init, route)
          : await this.fetch(url, {
              ...init,
              redirect: "manual",
              ...(body instanceof Readable ? { duplex: "half" } : {})
            } as RequestInit);
      useLog("TRACE", `${method} ${url.origin}${url.pathname} ${response.status}`);
      const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get("location") : null;
      if (!location || (method !== "GET" && method !== "HEAD")) {
        return { response, origin: url.origin };
      }
      await response.body?.cancel();
      if (++redirections > MAX_REDIRECTIONS) {
        throw new RegistryError(`Registry ${this.registry} redirects more than ${MAX_REDIRECTIONS} times`, 502);
      }
      try {
        url = normalizeOutboundUrl(new URL(location, url));
      } catch {
        throw new RegistryError(`Registry ${this.registry} sent an invalid redirection`, 502);
      }
      route = await this.checkTarget(url, "redirection");
    }
  }

  /**
   * Get a bearer token for scopes from the challenge realm
   *
   * @param challenge - the bearer challenge
   * @param scopes - the scopes, `repository:<name>:pull,push`
   * @returns the token
   */
  protected async getToken(challenge: AuthChallenge, scopes: string[]): Promise<string> {
    const credentials = this.options.credentials;
    if (credentials?.token) {
      return credentials.token;
    }
    const { realm, service } = challenge.parameters;
    if (!realm) {
      throw new RegistryError(`Registry ${this.registry} sent a bearer challenge without realm`, 401);
    }
    let url: URL;
    try {
      url = new URL(realm);
    } catch {
      throw new RegistryError(`Registry ${this.registry} sent a bearer challenge with an invalid realm`, 401);
    }
    let response: Response;
    if (credentials?.identityToken) {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: credentials.identityToken,
        client_id: "webda"
      });
      if (service) body.set("service", service);
      if (scopes.length) body.set("scope", scopes.join(" "));
      ({ response } = await this.send(
        "POST",
        url,
        "token service",
        () => ({ "content-type": "application/x-www-form-urlencoded" }),
        body.toString()
      ));
    } else {
      if (service) url.searchParams.set("service", service);
      for (const scope of scopes) {
        url.searchParams.append("scope", scope);
      }
      const headers: Record<string, string> = {};
      if (credentials?.username) {
        headers.authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password ?? ""}`).toString("base64")}`;
      }
      const tokenOrigin = normalizeOutboundUrl(url).origin;
      ({ response } = await this.send("GET", url, "token service", origin => (origin === tokenOrigin ? headers : {})));
    }
    if (!response.ok) {
      throw new RegistryError(
        `Cannot get a token from ${realm} for ${scopes.join(" ")}: ${response.status} ${await response.text()}`,
        response.status
      );
    }
    const json: any = await response.json();
    const token = json.token ?? json.access_token;
    if (!token) {
      throw new RegistryError(`Token service ${realm} returned no token`, 401);
    }
    return token;
  }

  /**
   * Authorization header for scopes, from the last challenge
   *
   * @param scopes - the scopes
   * @returns the header value, undefined before any challenge
   */
  protected async authorization(scopes: string[]): Promise<string | undefined> {
    const credentials = this.options.credentials;
    if (!this.challenge) {
      return credentials?.token ? `Bearer ${credentials.token}` : undefined;
    }
    if (this.challenge.scheme === "basic") {
      return credentials?.username
        ? `Basic ${Buffer.from(`${credentials.username}:${credentials.password ?? ""}`).toString("base64")}`
        : undefined;
    }
    const key = scopes.join(" ");
    if (!this.tokens.has(key)) {
      this.tokens.set(key, await this.getToken(this.challenge, scopes));
    }
    return `Bearer ${this.tokens.get(key)}`;
  }

  /**
   * Send an API request, authenticating on challenge
   *
   * The credentials of the registry are only sent to its own origin, and only its own challenges are answered.
   *
   * @param method - HTTP method
   * @param path - path or absolute URL (upload locations)
   * @param scopes - scopes the request needs
   * @param init - additional request options
   * @param init.headers - request headers
   * @param init.body - factory of the body, called again when the request is replayed
   * @returns the response
   */
  async request(
    method: string,
    path: string,
    scopes: string[],
    init: { headers?: Record<string, string>; body?: () => any } = {}
  ): Promise<Response> {
    const registryOrigin = new URL(this.baseUrl).origin;
    const url = normalizeOutboundUrl(path.startsWith("http") ? path : `${this.baseUrl}${path}`);
    for (let attempt = 0; ; attempt++) {
      const authorization = url.origin === registryOrigin ? await this.authorization(scopes) : undefined;
      const { response, origin } = await this.send(
        method,
        url,
        "location",
        target => ({ ...init.headers, ...(authorization && target === registryOrigin ? { authorization } : {}) }),
        init.body?.()
      );
      if (response.status !== 401 || attempt > 0 || origin !== registryOrigin) {
        return response;
      }
      const challenge = parseAuthChallenge(response.headers.get("www-authenticate"));
      if (!challenge) {
        return response;
      }
      await response.arrayBuffer().catch(() => undefined);
      this.challenge = challenge;
      this.tokens.delete(scopes.join(" "));
    }
  }

  /**
   * Throw a {@link RegistryError} for an unexpected response
   *
   * @param response - the response
   * @param action - what was attempted
   */
  protected async fail(response: Response, action: string): Promise<never> {
    const text = await response.text().catch(() => "");
    throw new RegistryError(`${action} on ${this.registry} failed: ${response.status} ${text}`.trim(), response.status);
  }

  /**
   * Fetch a manifest or index
   *
   * @param repository - the repository
   * @param reference - tag or digest
   * @returns the manifest
   */
  async getManifest(repository: string, reference: string): Promise<FetchedManifest> {
    const response = await this.request(
      "GET",
      `/v2/${repository}/manifests/${reference}`,
      [`repository:${repository}:pull`],
      {
        headers: { accept: MANIFEST_ACCEPT }
      }
    );
    if (!response.ok) {
      await this.fail(response, `Get manifest ${repository}:${reference}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const json = JSON.parse(bytes.toString());
    const digest = sha256(bytes);
    if (reference.startsWith("sha256:") && reference !== digest) {
      throw new RegistryError(`Manifest ${repository}@${reference} has digest ${digest}`, 500);
    }
    return {
      mediaType: json.mediaType ?? response.headers.get("content-type")?.split(";")[0],
      digest,
      bytes,
      json
    };
  }

  /**
   * Fetch a blob
   *
   * @param repository - the repository
   * @param digest - the blob digest
   * @returns the response with the content as body
   */
  async getBlob(repository: string, digest: string): Promise<Response> {
    const response = await this.request("GET", `/v2/${repository}/blobs/${digest}`, [`repository:${repository}:pull`]);
    if (!response.ok) {
      await this.fail(response, `Get blob ${repository}@${digest}`);
    }
    return response;
  }

  /**
   * Check whether a blob exists in a repository
   *
   * @param repository - the repository
   * @param digest - the blob digest
   * @returns true if present
   */
  async hasBlob(repository: string, digest: string): Promise<boolean> {
    const response = await this.request("HEAD", `/v2/${repository}/blobs/${digest}`, [
      `repository:${repository}:pull,push`
    ]);
    return response.ok;
  }

  /**
   * Mount a blob from another repository of the same registry
   *
   * @param repository - the target repository
   * @param digest - the blob digest
   * @param from - the source repository
   * @returns true when mounted, false when the registry does not support it or the blob is missing
   */
  async mountBlob(repository: string, digest: string, from: string): Promise<boolean> {
    const response = await this.request(
      "POST",
      `/v2/${repository}/blobs/uploads/?mount=${encodeURIComponent(digest)}&from=${encodeURIComponent(from)}`,
      [`repository:${repository}:pull,push`, `repository:${from}:pull`]
    );
    await response.arrayBuffer().catch(() => undefined);
    if (response.status === 201) {
      return true;
    }
    if (response.status === 202) {
      // Not mounted: the registry opened an upload session that is abandoned
      return false;
    }
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      return false;
    }
    return this.fail(response, `Mount blob ${digest} from ${from}`);
  }

  /**
   * Upload a blob in one request
   *
   * @param repository - the repository
   * @param digest - the blob digest
   * @param size - its size
   * @param body - factory of the content, called again if the request is replayed
   */
  async uploadBlob(repository: string, digest: string, size: number, body: () => Buffer | Readable): Promise<void> {
    const scopes = [`repository:${repository}:pull,push`];
    const start = await this.request("POST", `/v2/${repository}/blobs/uploads/`, scopes);
    await start.arrayBuffer().catch(() => undefined);
    if (start.status !== 202) {
      await this.fail(start, `Start upload of ${digest}`);
    }
    const uploadLocation = start.headers.get("location");
    if (!uploadLocation) {
      throw new WebdaError.BadRequest("Registry upload response has no Location header");
    }
    const location = new URL(uploadLocation, `${this.baseUrl}/`);
    location.searchParams.set("digest", digest);
    const response = await this.request("PUT", location.toString(), scopes, {
      headers: { "content-type": "application/octet-stream", "content-length": `${size}` },
      body
    });
    await response.arrayBuffer().catch(() => undefined);
    if (response.status !== 201) {
      await this.fail(response, `Upload of ${digest}`);
    }
  }

  /**
   * Put a manifest or index
   *
   * @param repository - the repository
   * @param reference - tag or digest
   * @param bytes - the exact bytes
   * @param mediaType - its media type
   * @returns the digest returned by the registry
   */
  async putManifest(repository: string, reference: string, bytes: Buffer, mediaType: string): Promise<string> {
    const response = await this.request(
      "PUT",
      `/v2/${repository}/manifests/${reference}`,
      [`repository:${repository}:pull,push`],
      {
        headers: { "content-type": mediaType },
        body: () => bytes
      }
    );
    await response.arrayBuffer().catch(() => undefined);
    if (response.status !== 201) {
      await this.fail(response, `Put manifest ${repository}:${reference}`);
    }
    return response.headers.get("docker-content-digest") ?? sha256(bytes);
  }
}
