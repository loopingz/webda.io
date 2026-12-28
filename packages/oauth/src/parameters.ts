import { ServiceParameters, WebdaError } from "@webda/core";

/** OAuth client definition */
export interface OAuthClient {
  /** client_id */
  id: string;
  /** Display name */
  name: string;
  /** Allowed redirect URIs; loopback http URIs match any port */
  redirect_uris: string[];
  /** Logo URL */
  logo?: string;
  /** Home page */
  client_uri?: string;
  /** Scope when the request has none */
  defaultScope?: string;
  /** Maximum scope ever granted */
  allowedScopes?: string;
  /**
   * Resource the tokens are bound to when the request names none (RFC 8707): the absolute URI of a registered
   * protected resource
   */
  defaultResource?: string;
  /**
   * Other protected resources (absolute URIs, RFC 8707 §2.2) every grant of the client may mint access tokens for,
   * besides the one it is bound to: a refresh or code exchange naming one gets a token with that audience from the
   * same refresh-token family. Registered protected resources only, never a resource of another application
   */
  resources?: string[];
  /** Device authorization grant allowed */
  deviceFlow?: boolean;
  /**
   * Longest life (s) of a grant of the client: its refresh tokens stop being exchanged that long after the consent,
   * and the user consents again. Unset, a grant lives as long as it is refreshed
   */
  maxSessionAge?: number;
  /** Loaded from a Client ID Metadata Document */
  metadataDocument?: boolean;
  /** Registered dynamically (RFC 7591) */
  registered?: boolean;
}

/**
 * Schemes without a dot a client may redirect to by default: the ones the code editors and terminals registered on
 * the machine of the user before RFC 8252, which their MCP clients use as callback
 */
export const CLIENT_REDIRECT_SCHEMES = [
  "cursor",
  "kiro",
  "trae",
  "vscode",
  "vscode-insiders",
  "vscodium",
  "warp",
  "windsurf",
  "windsurf-next",
  "zed"
];
/** Schemes a browser or the system handles itself: never the callback of a client */
const SYSTEM_SCHEMES = [
  ...["about", "blob", "chrome", "data", "edge", "file", "filesystem", "ftp", "http", "https", "intent"],
  ...["javascript", "mailto", "ms-settings", "sms", "tel", "vbscript", "view-source", "ws", "wss"]
];

/** Id of the built-in Webda CLI client */
export const WEBDA_CLI_CLIENT_ID = "webda-cli";

/**
 * Built-in Webda CLI client, used when the application lists `webda-cli` in its `clients`: the listed definition
 * completes this one. It has no default scope: the CLI asks for the operations it needs, and the consent page shows
 * them
 */
export const WEBDA_CLI_CLIENT: Omit<OAuthClient, "id"> = {
  name: "Webda CLI",
  redirect_uris: ["http://127.0.0.1/callback"],
  deviceFlow: true,
  maxSessionAge: 30 * 24 * 3600
};

/** Attributes of a client of the configuration: the others of {@link OAuthClient} are set by the server */
const CLIENT_ATTRIBUTES: Record<keyof Omit<OAuthClient, "id" | "metadataDocument" | "registered">, true> = {
  name: true,
  redirect_uris: true,
  logo: true,
  client_uri: true,
  defaultScope: true,
  allowedScopes: true,
  defaultResource: true,
  resources: true,
  deviceFlow: true,
  maxSessionAge: true
};

/**
 * Validate a statically configured client
 *
 * @param id - client_id
 * @param client - definition
 * @throws FatalInitError when the definition is invalid or has an attribute the server does not know: the application
 * does not start with a client that is not what its configuration says
 */
export function validateClient(id: string, client: any): void {
  const fail = (reason: string) => {
    throw new WebdaError.FatalInitError(`Invalid OAuth client "${id}": ${reason}`);
  };
  if (!id) fail("empty client id");
  if (typeof client !== "object" || Array.isArray(client)) fail("definition must be an object or null");
  if (client.client_secret !== undefined || client.token_endpoint_auth_method !== undefined) {
    fail("the clients are public, protected by PKCE: client_secret and token_endpoint_auth_method are not supported");
  }
  const unknown = Object.keys(client).filter(name => !Object.prototype.hasOwnProperty.call(CLIENT_ATTRIBUTES, name));
  if (unknown.length) fail(`unknown attribute ${unknown.join(", ")}`);
  if (typeof client.name !== "string" || !client.name) fail("name must be a non-empty string");
  if (!Array.isArray(client.redirect_uris) || !client.redirect_uris.every((u: unknown) => typeof u === "string")) {
    fail("redirect_uris must be an array of strings");
  }
  if (client.defaultResource !== undefined && !isHttpUrl(client.defaultResource)) {
    fail("defaultResource must be an absolute http(s) URL");
  }
  if (client.resources !== undefined && (!Array.isArray(client.resources) || !client.resources.every(isHttpUrl))) {
    fail("resources must be an array of absolute http(s) URLs");
  }
  if (client.maxSessionAge !== undefined && !(typeof client.maxSessionAge === "number" && client.maxSessionAge > 0)) {
    fail("maxSessionAge must be a positive number of seconds");
  }
}

/**
 * Validate the schemes the clients may redirect to
 * @param schemes - `clientRedirectSchemes` parameter
 * @throws FatalInitError when one is not a scheme, or is one a browser or the system handles itself
 */
function validateSchemes(schemes: unknown): void {
  const invalid = (scheme: unknown) =>
    typeof scheme !== "string" || !/^[a-z][a-z0-9+.-]*$/.test(scheme) || SYSTEM_SCHEMES.includes(scheme);
  if (!Array.isArray(schemes) || schemes.some(invalid)) {
    throw new WebdaError.FatalInitError(
      `Invalid OAuth clientRedirectSchemes ${JSON.stringify(schemes)}: private-use schemes in lower case, without colon`
    );
  }
}

/**
 * Check whether HTTP URL
 * @param value - value to check
 * @returns true when it is an absolute http or https URL
 */
function isHttpUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** OAuthServer parameters */
export class OAuthServerParameters extends ServiceParameters {
  /**
   * URL
   * @default "/oauth"
   */
  url: string;
  /**
   * Public URL of the application, the issuer of the server: its metadata, its pages and the audience of its tokens
   * are built from it, never from the `Host` header of a request. Required as soon as the server is reached on
   * another host than a loopback one (`localhost`, `127.0.0.1`, `[::1]`), where the request origin is used when it
   * is not set. When set, the access tokens carry it as `iss` with the RFC 9068 `at+jwt` type, so another
   * application can verify them (see `resources`)
   */
  issuer?: string;
  /**
   * Protected resources served by other applications (absolute URIs, RFC 8707): accepted as a `resource` or a client
   * `defaultResource`, never chosen by default. Their tokens are verified from the issuer keys, so they require
   * `issuer`, an asymmetric `CryptoService` algorithm and its published JWKS (`url`)
   * @default []
   */
  resources: string[];
  /**
   * Static clients by id. The built-in `webda-cli` client (device flow) is only enabled when listed, `{}` for its
   * built-in definition; a `null` entry is ignored
   */
  clients: Record<string, Partial<Omit<OAuthClient, "id">> | null>;
  /**
   * Whether client metadata documents is enabled
   * @default true
   */
  clientMetadataDocuments: boolean;
  /**
   * Hosts allowed to serve Client ID Metadata Documents.
   * Empty (default): any public host is accepted. Non-empty: only these hosts are accepted, and they bypass the
   * private address check (so internal hosts can be listed)
   */
  clientMetadataHosts: string[];
  /**
   * Client metadata timeout
   * @default 5
   */
  clientMetadataTimeout: number;
  /**
   * Client metadata cache TTL
   * @default 3600
   */
  clientMetadataCacheTtl: number;
  /**
   * Ports a Client ID Metadata Document may be served on. Add others for development or tests only: the server sends
   * a request to the address an anonymous caller names
   * @default [443]
   */
  clientMetadataPorts: number[];
  /**
   * How long (s) after it was read the last document of a client still answers the refreshes of its tokens while its
   * host does not answer; 0 to refuse them. A host that answers that the document is gone ends them at once
   * @default 86400
   */
  clientMetadataStaleTtl: number;
  /** Documents of unknown clients read per client address (IPv6 /64 prefix) in the window
   * @default 20 */
  clientMetadataRateLimit: number;
  /** Window of the metadata document rate limit (s)
   * @default 600 */
  clientMetadataRateWindow: number;
  /**
   * Documents of unknown clients read at the same time; one client address uses at most a quarter of them
   * @default 20
   */
  clientMetadataMaxRequests: number;
  /**
   * Application login page, receives `?redirect=`, and `&prompt=login` when the client asks for a new login: the page
   * must then log in again a user who is already logged in, as the providers of `@webda/auth` do
   */
  loginUrl: string;
  /** Consent UI; defaults to the built-in page */
  consentUrl?: string;
  /** Device code entry UI; defaults to the built-in page */
  deviceUrl?: string;
  /** Result UI; defaults to the built-in page */
  resultUrl?: string;
  /** Access token lifetime (s); defaults to TokenService */
  accessTtl?: number;
  /** Refresh token lifetime (s); defaults to TokenService */
  refreshTtl?: number;
  /**
   * Code TTL
   * @default 60
   */
  codeTtl: number;
  /**
   * Device code TTL
   * @default 600
   */
  deviceCodeTtl: number;
  /**
   * Device poll interval
   * @default 5
   */
  devicePollInterval: number;
  /**
   * Whether remember consent is enabled
   * @default true
   */
  rememberConsent: boolean;
  /**
   * Remember consent TTL
   * @default 7776000
   */
  rememberConsentTtl: number;
  /** Lifetime of a registered client never used (s)
   * @default 86400 */
  registrationUnusedTtl: number;
  /** Lifetime of a registered client since its last use (s)
   * @default 7776000 */
  registrationIdleTtl: number;
  /** Dynamic client registration (RFC 7591); defaults to `open` when a protected resource is registered, else `off` */
  registration?: "open" | "off";
  /**
   * Schemes without a dot accepted in the redirect URIs of the registered and metadata document clients, besides
   * https, loopback http and the schemes named after a domain (`com.example.app`). Replaces the default list, the
   * schemes of the editors and terminals that existing MCP clients use: `cursor`, `kiro`, `trae`, `vscode`,
   * `vscode-insiders`, `vscodium`, `warp`, `windsurf`, `windsurf-next`, `zed`
   */
  clientRedirectSchemes: string[];
  /** Globs every redirect URI of a registration must match one of */
  registrationRedirectPatterns?: string[];
  /** Registrations allowed per client IP in the window
   * @default 20 */
  registrationRateLimit: number;
  /** Window of the registration rate limit (s)
   * @default 3600 */
  registrationRateWindow: number;
  /** Advertised scopes; defaults to the top-level operation groups */
  scopesSupported?: string[];

  /**
   * @param params - raw parameters
   * @returns this
   * @override
   */
  load(params: any = {}): this {
    super.load(params);
    this.url ??= "/oauth";
    this.clients = { ...(this.clients ?? {}) };
    const cli = Object.prototype.hasOwnProperty.call(this.clients, WEBDA_CLI_CLIENT_ID)
      ? this.clients[WEBDA_CLI_CLIENT_ID]
      : undefined;
    if (cli !== undefined && cli !== null && typeof cli === "object" && !Array.isArray(cli)) {
      this.clients[WEBDA_CLI_CLIENT_ID] = { ...WEBDA_CLI_CLIENT, ...cli };
    }
    for (const [id, client] of Object.entries(this.clients)) {
      if (client !== null) validateClient(id, client);
    }
    this.clientRedirectSchemes ??= [...CLIENT_REDIRECT_SCHEMES];
    validateSchemes(this.clientRedirectSchemes);
    this.resources ??= [];
    this.clientMetadataDocuments ??= true;
    this.clientMetadataHosts ??= [];
    this.clientMetadataTimeout ??= 5;
    this.clientMetadataCacheTtl ??= 3600;
    this.clientMetadataPorts ??= [443];
    this.clientMetadataStaleTtl ??= 86400;
    this.clientMetadataRateLimit ??= 20;
    this.clientMetadataRateWindow ??= 600;
    this.clientMetadataMaxRequests ??= 20;
    this.codeTtl ??= 60;
    this.deviceCodeTtl ??= 600;
    this.devicePollInterval ??= 5;
    this.rememberConsent ??= true;
    this.rememberConsentTtl ??= 90 * 24 * 3600;
    this.registrationUnusedTtl ??= 86400;
    this.registrationIdleTtl ??= 7776000;
    this.registrationRateLimit ??= 20;
    this.registrationRateWindow ??= 3600;
    return this;
  }
}
