import { isDeepStrictEqual } from "node:util";
import {
  WebdaError,
  type BearerTokenResolver,
  Context,
  Counter,
  Service,
  ServiceParameters,
  Session,
  registerBearerResolver,
  registerOperationAuthorizer,
  scopeAuthorizer,
  setSessionCredential,
  unregisterBearerResolver,
  useDynamicService,
  useMetric
} from "@webda/core";
import { useLog } from "@webda/workout";
import * as jose from "jose";
import { OIDCConfigurationError, OIDCTokenInvalid } from "./errors.js";
import { matchAnyGlob } from "./glob.js";
import { checkIssuerUrl } from "./issuer.service.js";

/**
 * An external issuer whose tokens this application accepts
 */
export interface TrustedIssuer {
  /**
   * Exact issuer string compared to `iss` (no glob)
   */
  issuer: string;
  /**
   * Short name of the issuer, the first segment of the principal of its applications: `<namespace>/<name>`.
   * Unique among the trusted issuers, letters, digits, `.`, `_` and `-` only. Required for an `application` issuer
   *
   * @example "gha"
   */
  namespace?: string;
  /**
   * Override discovery
   *
   * @default `${issuer}/.well-known/openid-configuration` → jwks_uri
   */
  jwksUri?: string;
  /**
   * Accepted audiences
   *
   * @default [OIDCVerifier.audience]
   */
  audiences?: string[];
  /**
   * Allowed algorithms, never "none" nor HS*
   *
   * @default ["RS256","ES256"]
   */
  algorithms?: string[];
  /**
   * Claim conditions, all must match: values are globs (`*` does not cross `/`). Required for an `application` issuer:
   * write `{}` to accept every subject that the issuer signs
   *
   * @example { "sub": "repo:loopingz/*:ref:refs/heads/main" }
   */
  claims?: Record<string, string | string[]>;
  /**
   * How to build the name of the application inside the issuer namespace, template over claims. The principal is
   * `<namespace>/<name>`: IAM sees `app:<namespace>/<name>`. A character of the name outside `A-Z a-z 0-9 : . _ / @ -`
   * is percent-encoded, so two different names never give the same principal
   *
   * @example "${webda_app}" for a Webda `OIDCIssuer`
   * @default "${sub}"
   */
  principal?: string;
  /**
   * Extra static groups, IAM sees them as `app-group:<group>`
   */
  groups?: string[];
  /**
   * Max token lifetime accepted (exp - iat) in seconds
   *
   * @default OIDCVerifier.maxTokenAge
   */
  maxTokenAge?: number;
  /**
   * Session given by a valid token
   *
   * - `application`: a workload token, the caller is the application `app:<principal>`
   * - `user`: an access token (`typ: at+jwt`, RFC 9068) of a Webda `OAuthServer` bound to this application, the
   *   caller is its user, restricted to the token scope. The issuer revocations are only seen when the token expires
   *
   * @default "application"
   */
  session?: "application" | "user";
  /**
   * Name of the space of users an issuer with `session: "user"` belongs to. Two such issuers must have the same one:
   * the same `sub` is then the same local user, whichever issuer signed the token. Declare it only for issuers that
   * share their users, such as two servers on the same user store
   *
   * @example "company"
   */
  userSpace?: string;
}

/**
 * Identity of a verified caller: an application, or a user for the `user` trusted issuers
 */
export interface AppIdentity {
  /**
   * Session the identity gives, see {@link TrustedIssuer.session}
   */
  session: "application" | "user";
  /**
   * Token issuer
   */
  issuer: string;
  /**
   * Token subject
   */
  subject: string;
  /**
   * Application principal `<namespace>/<name>`, IAM sees it as `app:<principal>`; the user id for a user
   */
  principal: string;
  /**
   * Static groups of the trusted issuer
   */
  groups: string[];
  /**
   * Verified claims
   */
  claims: Record<string, unknown>;
  /**
   * Token expiration timestamp in milliseconds
   */
  expiresAt: number;
}

/**
 * Parameters of the OIDC verifier
 */
export class OIDCVerifierParameters extends ServiceParameters {
  /**
   * Default expected audience, usually this application public URL
   */
  audience: string;
  /**
   * Issuers whose tokens are accepted
   *
   * @default []
   */
  trustedIssuers: TrustedIssuer[];
  /**
   * Clock skew in seconds
   *
   * @default 30
   */
  clockTolerance: number;
  /**
   * Max token lifetime accepted (exp - iat) in seconds
   *
   * @default 3600
   */
  maxTokenAge: number;
  /**
   * Discovery and JWKS cache in seconds
   *
   * @default 600
   */
  jwksCacheTtl: number;
  /**
   * Timeout of the discovery and JWKS requests in milliseconds
   *
   * @default 5000
   */
  requestTimeout: number;
  /**
   * Largest discovery or JWKS document accepted, in bytes
   *
   * @default 1048576
   */
  maxResponseSize: number;
}

/**
 * Normalized trusted issuer
 */
type IssuerConfig = Required<Omit<TrustedIssuer, "jwksUri" | "namespace" | "userSpace">> &
  Pick<TrustedIssuer, "jwksUri" | "namespace">;

/**
 * Runtime state of a trusted issuer
 */
interface IssuerState {
  /**
   * Configuration
   */
  config: IssuerConfig;
  /**
   * Remote key set
   */
  keys?: jose.JWTVerifyGetKey;
  /**
   * jwks_uri of the key set
   */
  jwksUri?: string;
  /**
   * Last discovery, in milliseconds
   */
  discoveredAt: number;
  /**
   * In-flight discovery
   */
  pending?: Promise<jose.JWTVerifyGetKey>;
  /**
   * Consecutive failed requests to the issuer
   */
  failures: number;
  /**
   * No request is sent to the issuer before this time, in milliseconds
   */
  retryAt: number;
}

/**
 * Algorithms that can never verify a workload token
 */
const FORBIDDEN_ALGORITHMS = /^(none|HS\d*)$/i;

/**
 * Delay before retrying a failed discovery, in milliseconds
 */
const DISCOVERY_RETRY = 30_000;

/**
 * Delay before contacting again an issuer that did not answer, in milliseconds: doubled at each failure
 */
const FAILURE_RETRY = 5_000;

/**
 * Longest delay before contacting again an issuer that did not answer, in milliseconds
 */
const FAILURE_RETRY_MAX = 30_000;

/**
 * Accepted issuer namespaces
 */
const NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * JWT `typ` of the OAuth access tokens (RFC 9068)
 */
const ACCESS_TOKEN_TYPE = "at+jwt";

/**
 * Claims every user access token of a Webda OAuthServer carries
 */
const USER_CLAIMS = ["sub", "ident", "fam"];

/**
 * Check whether access token type
 * @param typ - a JWT `typ` header
 * @returns true for an OAuth access token type, in its short or media type form
 */
function isAccessTokenType(typ: unknown): boolean {
  return typeof typ === "string" && typ.toLowerCase().replace(/^application\//, "") === ACCESS_TOKEN_TYPE;
}

/**
 * Check whether an issuer URL is a loopback HTTP address (local development only)
 * @param issuer - the issuer string
 * @returns true when the issuer uses http:// on localhost / 127.0.0.1 / [::1]
 */
function isLoopbackHttp(issuer: string): boolean {
  try {
    const parsed = new URL(issuer);
    return parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Check a key set url: absolute, https (http on loopback only when permitted by a loopback issuer)
 * @param url - the url
 * @param allowLoopback - allow http:// on loopback hosts (localhost, 127.0.0.1, [::1])
 * @returns true when acceptable
 */
function isSecureUrl(url: unknown, allowLoopback: boolean = false): boolean {
  if (typeof url !== "string") {
    return false;
  }
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" ||
      (allowLoopback && parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))
    );
  } catch {
    return false;
  }
}

/**
 * Read a response body up to a size
 * @param res - the response
 * @param max - the largest body accepted, in bytes
 * @returns the body
 * @throws Error when the body is larger
 */
async function readBounded(res: Response, max: number): Promise<string> {
  const tooLarge = () => new Error(`response larger than ${max} bytes`);
  if (!res.body) {
    return "";
  }
  if (Number(res.headers.get("content-length")) > max) {
    await res.body.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) {
      // Leaving the loop cancels the stream: the rest is never downloaded
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Return true when the claim, or one of its values for an array, matches
 * @param value - a claim value
 * @param patterns - accepted globs
 * @returns true when the claim, or one of its values for an array, matches
 */
function claimMatches(value: unknown, patterns: string | string[]): boolean {
  return (Array.isArray(value) ? value : [value]).some(
    v => ["string", "number", "boolean"].includes(typeof v) && matchAnyGlob(String(v), patterns)
  );
}

/**
 * Return a loggable reason, never containing the token
 * @param err - an error
 * @returns a loggable reason, never containing the token
 */
function reason(err: any): string {
  return err?.code ? `${err.code}: ${err.message}` : String(err?.message ?? err);
}

/**
 * Verify OIDC tokens of trusted issuers and authenticate the caller as an application
 *
 * Registered as a Bearer resolver: a `Authorization: Bearer <jwt>` that is not a TokenService access token is
 * verified here, and a valid one gives a stateless application session (`app:<principal>` for IAM).
 *
 * @WebdaModda OIDCVerifier
 */
export class OIDCVerifier<T extends OIDCVerifierParameters = OIDCVerifierParameters>
  extends Service<T>
  implements BearerTokenResolver
{
  /**
   * Trusted issuers by exact issuer string
   */
  protected issuers = new Map<string, IssuerState>();
  /**
   * Cache and timeout of the key sets
   */
  protected keySetOptions: { cacheMaxAge: number; timeoutDuration: number };
  /**
   * `oidc_verify_total{issuer,result}`
   */
  protected verifyCounter: Counter<string>;

  /**
   * Register as a Bearer resolver
   * @returns this
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => this.useTrustedIssuers(params));
    this.parameters.with(({ jwksCacheTtl, requestTimeout }) => {
      this.keySetOptions = { cacheMaxAge: jwksCacheTtl * 1000, timeoutDuration: requestTimeout };
      // A key set keeps the options it was created with
      for (const state of this.issuers.values()) state.keys = undefined;
    });
    this.verifyCounter = useMetric(Counter, {
      name: "oidc_verify_total",
      help: "OIDC token verifications",
      labelNames: ["issuer", "result"]
    });
    registerBearerResolver(this);
    return this;
  }

  /**
   * Validate the configuration of the trusted issuers, and trust them in place of the former ones
   * @param params - the parameters
   * @param params.audience - the `audience` parameter
   * @param params.trustedIssuers - the `trustedIssuers` parameter
   * @param params.maxTokenAge - the `maxTokenAge` parameter
   * @throws OIDCConfigurationError when an issuer is not valid: the former ones stay
   */
  protected useTrustedIssuers({ audience, trustedIssuers, maxTokenAge }: T): void {
    const issuers = new Map<string, IssuerState>();
    const namespaces = new Set<string | undefined>();
    for (const trusted of trustedIssuers) {
      if (typeof trusted?.issuer !== "string" || !trusted.issuer) {
        throw new OIDCConfigurationError(`${this.getName()}: trustedIssuers[].issuer is required`);
      }
      const name = `${this.getName()}: issuer ${trusted.issuer}`;
      if (issuers.has(trusted.issuer)) {
        throw new OIDCConfigurationError(`${name} is defined twice`);
      }
      if (trusted.jwksUri !== undefined) {
        if (!isSecureUrl(trusted.jwksUri, isLoopbackHttp(trusted.issuer))) {
          throw new OIDCConfigurationError(`${name} jwksUri must be an https URL`);
        }
      } else {
        const invalid = checkIssuerUrl(trusted.issuer);
        if (invalid) {
          throw new OIDCConfigurationError(`${name} ${invalid} (or set jwksUri)`);
        }
      }
      const audiences = trusted.audiences ?? (audience ? [audience] : []);
      if (!audiences.length) {
        throw new OIDCConfigurationError(`${name} has no audience`);
      }
      const session = trusted.session ?? "application";
      if (!["application", "user"].includes(session)) {
        throw new OIDCConfigurationError(`${name} session must be "application" or "user"`);
      }
      const { namespace } = trusted;
      if (
        namespace === undefined
          ? session === "application"
          : typeof namespace !== "string" || !NAMESPACE.test(namespace)
      ) {
        throw new OIDCConfigurationError(
          `${name} requires a namespace (letters, digits, ".", "_" and "-"): its applications are app:<namespace>/<name>`
        );
      }
      if (namespace !== undefined && namespaces.has(namespace)) {
        throw new OIDCConfigurationError(`${name} namespace ${namespace} is used by another issuer`);
      }
      namespaces.add(namespace);
      const { claims } = trusted;
      if ((claims ?? undefined) === undefined) {
        if (session === "application") {
          throw new OIDCConfigurationError(
            `${name} requires claims, the conditions on its tokens: "claims": {} accepts every subject that it signs`
          );
        }
      } else if (typeof claims !== "object" || Array.isArray(claims)) {
        throw new OIDCConfigurationError(`${name} claims must be an object`);
      }
      const algorithms = trusted.algorithms ?? ["RS256", "ES256"];
      if (!algorithms.length || algorithms.some(alg => FORBIDDEN_ALGORITHMS.test(alg))) {
        throw new OIDCConfigurationError(`${name} algorithms must be asymmetric`);
      }
      issuers.set(trusted.issuer, {
        config: {
          issuer: trusted.issuer,
          namespace,
          jwksUri: trusted.jwksUri,
          audiences,
          algorithms,
          claims: claims ?? {},
          principal: trusted.principal ?? "${sub}",
          groups: trusted.groups ?? [],
          maxTokenAge: trusted.maxTokenAge ?? maxTokenAge,
          session
        },
        discoveredAt: 0,
        failures: 0,
        retryAt: 0
      });
    }
    const userIssuers = trustedIssuers.filter(({ session }) => session === "user");
    if (
      userIssuers.length > 1 &&
      userIssuers.some(({ userSpace }) => !userSpace || userSpace !== userIssuers[0].userSpace)
    ) {
      throw new OIDCConfigurationError(
        `${this.getName()}: issuers ${userIssuers.map(({ issuer }) => issuer).join(", ")} have session "user": the ` +
          `same subject is the same local user. Set the same userSpace on each if they share their users`
      );
    }
    for (const [issuer, state] of issuers) {
      const former = this.issuers.get(issuer);
      // Its keys are already known
      if (former && isDeepStrictEqual(former.config, state.config)) issuers.set(issuer, former);
    }
    this.issuers = issuers;
    // Fail closed: the scope of a user token is enforced even without a TokenService
    if ([...issuers.values()].some(state => state.config.session === "user")) {
      registerOperationAuthorizer(scopeAuthorizer);
    }
  }

  /**
   * Return the namespaces of the application issuers: `@webda/iam` reports the attachments that use none
   * @returns the namespaces
   */
  getApplicationNamespaces(): string[] {
    return [...this.issuers.values()]
      .filter(({ config }) => config.session === "application")
      .map(({ config }) => config.namespace!);
  }

  /**
   * Unregister the Bearer resolver
   */
  async stop(): Promise<void> {
    unregisterBearerResolver(this);
    await super.stop();
  }

  /**
   * @override
   */
  async resolveBearer(token: string, _context: Context): Promise<Session | undefined> {
    // A verifier of a previous application instance must not authenticate for the current one
    let active: unknown;
    try {
      active = useDynamicService(this.getName());
    } catch {
      active = undefined;
    }
    if (active !== this) {
      unregisterBearerResolver(this);
      return undefined;
    }
    const identity = await this.verify(token);
    if (!identity) {
      return undefined;
    }
    const session = new Session();
    // The signature was checked: only its expiry ends it, not an issuer that cannot be reached
    setSessionCredential(session, {
      userId: identity.session === "user" ? identity.principal : undefined,
      expiresAt: identity.expiresAt,
      isActive: async () => true
    });
    if (identity.session === "user") {
      return this.userSession(session, identity.claims);
    }
    session.loginApplication({
      principal: identity.principal,
      issuer: identity.issuer,
      subject: identity.subject,
      groups: identity.groups,
      claims: identity.claims
    });
    return session;
  }

  /**
   * Log a session in as the user of a verified access token, like a local access token. The refresh family is not
   * kept: it belongs to the issuer
   * @param session - the session
   * @param claims - the verified claims
   * @returns the session
   */
  protected userSession(session: Session, claims: Record<string, any>): Session {
    const mfa = claims.mfa === "verified" ? "verified" : "none";
    const mfaAt = typeof claims.mfaAt === "number" ? claims.mfaAt : undefined;
    session.login(claims.sub, claims.ident, {
      provider: claims.provider,
      amr: claims.amr,
      mfa,
      mfaAt,
      mfaVerifications: claims.mfaVerifications
    });
    session.roles = claims.roles;
    session.authAt = claims.authAt;
    if (typeof claims.client_id === "string") {
      session.clientId = claims.client_id;
    }
    if (typeof claims.scope === "string") {
      session.scopes = claims.scope.split(" ").filter(Boolean);
    } else if (session.clientId !== undefined) {
      session.scopes = [];
    }
    return session;
  }

  /**
   * Verify a token
   * @param token - the JWT
   * @returns the application identity, undefined when the token is not valid
   */
  async verify(token: string): Promise<AppIdentity | undefined> {
    let issuer: unknown;
    try {
      issuer = jose.decodeJwt(token).iss;
    } catch {
      this.refuse(undefined, "malformed", "malformed token");
      return undefined;
    }
    // Only configured issuers are ever contacted: an attacker cannot choose the url
    const state = typeof issuer === "string" ? this.issuers.get(issuer) : undefined;
    if (!state) {
      this.refuse(undefined, "untrusted", "untrusted issuer");
      return undefined;
    }
    const { config } = state;
    try {
      const { payload, protectedHeader } = await jose.jwtVerify(token, await this.getKeySet(state), {
        issuer: config.issuer,
        audience: config.audiences,
        algorithms: config.algorithms,
        clockTolerance: this.parameters.clockTolerance,
        maxTokenAge: config.maxTokenAge,
        requiredClaims: ["exp", "iat"]
      });
      // requiredClaims guarantees both
      const exp = payload.exp as number;
      const iat = payload.iat as number;
      if (exp - iat > config.maxTokenAge) {
        throw new WebdaError.CodeError("OIDC_ERROR", "token lifetime exceeds maxTokenAge");
      }
      // A user access token never authenticates an application, nor a workload token a user
      const user = config.session === "user";
      const missing = USER_CLAIMS.find(claim => typeof payload[claim] !== "string" || !payload[claim]);
      if (user) {
        if (!isAccessTokenType(protectedHeader.typ)) {
          throw new WebdaError.CodeError("OIDC_ERROR", "not an access token (typ)");
        }
        if (missing) {
          throw new WebdaError.CodeError("OIDC_ERROR", `access token claim ${missing} is missing`);
        }
        if (payload.webda_app !== undefined) {
          throw new WebdaError.CodeError("OIDC_ERROR", "workload token");
        }
      } else if (!missing) {
        // Client credentials access tokens of other issuers are `at+jwt` too: only Webda user tokens are refused
        throw new WebdaError.CodeError("OIDC_ERROR", "user access tokens are not workload tokens");
      }
      for (const [claim, patterns] of Object.entries(config.claims)) {
        if (!claimMatches(payload[claim], patterns)) {
          throw new WebdaError.CodeError("OIDC_ERROR", `claim ${claim} does not match`);
        }
      }
      const identity: AppIdentity = {
        session: config.session,
        issuer: config.issuer,
        subject: payload.sub ?? "",
        principal: user ? (payload.sub as string) : this.buildPrincipal(config, payload),
        groups: [...config.groups],
        claims: payload,
        expiresAt: exp * 1000
      };
      this.verifyCounter.inc({ issuer: config.issuer, result: "success" });
      return identity;
    } catch (err) {
      this.refuse(config.issuer, "refused", reason(err));
      return undefined;
    }
  }

  /**
   * Verify a token or throw
   * @param token - the JWT
   * @returns the application identity
   * @throws OIDCTokenInvalid when the token is not valid
   */
  async verifyOrFail(token: string): Promise<AppIdentity> {
    const identity = await this.verify(token);
    if (!identity) {
      throw new OIDCTokenInvalid("Invalid OIDC token");
    }
    return identity;
  }

  /**
   * Count and log a refusal
   * @param issuer - the trusted issuer, undefined when the token issuer is not trusted
   * @param result - the metric result
   * @param why - the reason, never the token
   */
  protected refuse(issuer: string | undefined, result: string, why: string): void {
    // Untrusted issuers share one label: an attacker cannot grow the metric cardinality
    this.verifyCounter.inc({ issuer: issuer ?? "untrusted", result });
    useLog("DEBUG", `${this.getName()} refused an OIDC token${issuer ? ` from ${issuer}` : ""}: ${why}`);
  }

  /**
   * Build the principal of an application: the namespace of its issuer, then its name from the template.
   *
   * The namespace has no `/` and the name is percent-encoded, `%` included: a principal comes from one issuer and
   * one name only
   * @param config - the issuer, `${claim}` placeholders in its principal template
   * @param claims - the verified claims
   * @returns the principal
   */
  protected buildPrincipal(config: IssuerConfig, claims: Record<string, unknown>): string {
    const name = config.principal.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (_match, claim: string) => {
      const value = claims[claim];
      if (!["string", "number", "boolean"].includes(typeof value)) {
        throw new WebdaError.CodeError("OIDC_ERROR", `principal claim ${claim} is missing`);
      }
      return String(value);
    });
    if (!name) {
      throw new WebdaError.CodeError("OIDC_ERROR", "empty principal");
    }
    // Every lone surrogate has the same encoding
    if (/\p{Cs}/u.test(name)) {
      throw new WebdaError.CodeError("OIDC_ERROR", "principal is not well-formed Unicode");
    }
    const encoded = name.replace(/[^A-Za-z0-9:._/@-]+/g, part =>
      [...Buffer.from(part, "utf8")].map(byte => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("")
    );
    return `${config.namespace}/${encoded}`;
  }

  /**
   * Get the key set of an issuer: its jwksUri, or the one discovered, cached `jwksCacheTtl`
   * @param state - the issuer state
   * @returns the key set
   */
  protected async getKeySet(state: IssuerState): Promise<jose.JWTVerifyGetKey> {
    if (state.config.jwksUri) {
      state.keys ??= this.createKeySet(state, state.config.jwksUri);
      return state.keys;
    }
    if (state.keys && Date.now() - state.discoveredAt < this.parameters.jwksCacheTtl * 1000) {
      return state.keys;
    }
    state.pending ??= this.discover(state).finally(() => {
      state.pending = undefined;
    });
    return state.pending;
  }

  /**
   * Fetch the discovery document of an issuer
   * @param state - the issuer state
   * @returns the key set
   */
  protected async discover(state: IssuerState): Promise<jose.JWTVerifyGetKey> {
    const { issuer } = state.config;
    try {
      this.checkAvailable(state);
      const base = issuer.replace(/\/+$/, "");
      let res = await this.fetchMetadata(`${base}/.well-known/openid-configuration`);
      if (res.status === 404) {
        // An OAuth authorization server publishes RFC 8414 metadata, inserted before the issuer path
        const url = new URL(base);
        res = await this.fetchMetadata(
          `${url.origin}/.well-known/oauth-authorization-server${url.pathname.replace(/\/+$/, "")}`
        );
      }
      if (!res.ok) {
        throw new WebdaError.CodeError("OIDC_ERROR", `discovery returned HTTP ${res.status}`);
      }
      const document: any = JSON.parse(await readBounded(res, this.parameters.maxResponseSize));
      if (document?.issuer !== issuer) {
        throw new WebdaError.CodeError("OIDC_ERROR", "discovery issuer does not match");
      }
      if (!isSecureUrl(document.jwks_uri, isLoopbackHttp(issuer))) {
        throw new WebdaError.CodeError("OIDC_ERROR", "discovery jwks_uri is not an https URL");
      }
      // Keep the key set, and its cooldown, while the url does not change
      if (!state.keys || state.jwksUri !== document.jwks_uri) {
        state.keys = this.createKeySet(state, document.jwks_uri);
        state.jwksUri = document.jwks_uri;
      }
      state.discoveredAt = Date.now();
      state.failures = 0;
      return state.keys;
    } catch (err) {
      if (!state.keys) {
        throw this.unavailable(state, err);
      }
      // Keep the address of the keys, retry later: the key set itself forgets its keys after jwksCacheTtl
      useLog(
        "WARN",
        `${this.getName()} discovery of ${issuer} failed, its last jwks_uri is still used. If the keys cannot be ` +
          `fetched either, its tokens are refused ${this.parameters.jwksCacheTtl} s after the last fetch: ${reason(err)}`
      );
      state.discoveredAt = Date.now() - this.parameters.jwksCacheTtl * 1000 + DISCOVERY_RETRY;
      return state.keys;
    }
  }

  /**
   * Refuse to contact an issuer that failed, until its retry time
   * @param state - the issuer state
   * @throws Error while the issuer is not contacted
   */
  protected checkAvailable(state: IssuerState): void {
    const wait = state.retryAt - Date.now();
    if (wait > 0) {
      throw new WebdaError.CodeError(
        "OIDC_ERROR",
        `issuer did not answer, next attempt in ${Math.ceil(wait / 1000)} s`
      );
    }
  }

  /**
   * Remember that an issuer failed: the delay before the next request doubles at each failure
   * @param state - the issuer state
   * @param err - the failure
   * @returns the failure
   */
  protected unavailable(state: IssuerState, err: unknown): unknown {
    if (Date.now() >= state.retryAt) {
      state.retryAt = Date.now() + Math.min(FAILURE_RETRY * 2 ** state.failures, FAILURE_RETRY_MAX);
      state.failures++;
    }
    return err;
  }

  /**
   * Fetch the key set of an issuer for jose: bounded, never redirected, not sent while the issuer is failing
   * @param state - the issuer state
   * @param url - the JWKS url
   * @param init - the request of jose, with its timeout
   * @returns the response
   */
  protected async fetchKeys(state: IssuerState, url: string, init: RequestInit): Promise<Response> {
    this.checkAvailable(state);
    try {
      const res = await fetch(url, { ...init, redirect: "error" });
      if (res.status !== 200) {
        throw new WebdaError.CodeError("OIDC_ERROR", `JWKS returned HTTP ${res.status}`);
      }
      const body = await readBounded(res, this.parameters.maxResponseSize);
      state.failures = 0;
      return new Response(body, { status: 200 });
    } catch (err) {
      throw this.unavailable(state, err);
    }
  }

  /**
   * Fetch metadata
   * @param url - a discovery url
   * @returns the response, redirects refused
   */
  protected fetchMetadata(url: string): Promise<Response> {
    return fetch(url, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(this.parameters.requestTimeout)
    });
  }

  /**
   * Create a remote key set: an unknown `kid` refetches at most once per cooldown
   * @param state - the issuer state
   * @param url - the JWKS url
   * @returns the key set
   */
  protected createKeySet(state: IssuerState, url: string): jose.JWTVerifyGetKey {
    return jose.createRemoteJWKSet(new URL(url), {
      ...this.keySetOptions,
      cooldownDuration: DISCOVERY_RETRY,
      [jose.customFetch]: (target: string, init: RequestInit) => this.fetchKeys(state, target, init)
    });
  }
}
