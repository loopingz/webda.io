import {
  HttpContext,
  IOperationContext,
  OwnerModel,
  WebContext,
  WebdaError,
  runAsSystem,
  useRegistry,
  useUserResolver
} from "@webda/core";
import { createChecker } from "is-in-subnet";
import {
  compileKeyPattern,
  matchesKeyPattern,
  MAX_PATTERNS,
  ORIGINS_REGISTRY_ENTRY,
  type HawkCredentials
} from "./credentials.js";
import { randomBytes } from "node:crypto";

/**
 * Subnet checkers per key, kept out of the model attributes
 */
const checkers = new WeakMap<ApiKey, (address: string) => boolean>();

/** Prefix of an origin that is a pattern */
const PATTERN_PREFIX = "regexp://";
/** Methods a key can be restricted on: a PATCH is checked as a PUT */
const METHODS = ["GET", "PUT", "DELETE", "POST", "OPTIONS"];

/**
 * An address or a subnet of a whitelist as a subnet: a lone address is the subnet of that address only
 * @param entry - the address or subnet
 * @returns the subnet
 */
function toSubnet(entry: string): string {
  if (entry.includes("/")) return entry;
  return `${entry}/${entry.includes(":") ? 128 : 32}`;
}

/**
 * Check a list of patterns of a key
 * @param name - what the list is, for the error
 * @param patterns - the patterns
 * @param prefix - what a pattern starts with: the other entries are then read by `exact`
 * @param exact - refuses an entry that is not a pattern
 * @throws BadRequest for a list that is too long and for a refused pattern, with the reason
 */
function checkPatterns(name: string, patterns: unknown, prefix: string = "", exact?: (entry: string) => void): void {
  if (!Array.isArray(patterns) || patterns.some(pattern => typeof pattern !== "string")) {
    throw new WebdaError.BadRequest(`${name} must be a list of strings`);
  }
  if (patterns.length > MAX_PATTERNS) {
    throw new WebdaError.BadRequest(`${name} has more than ${MAX_PATTERNS} entries`);
  }
  for (const pattern of patterns as string[]) {
    if (exact && !pattern.startsWith(prefix)) {
      exact(pattern);
      continue;
    }
    try {
      compileKeyPattern(pattern.substring(prefix.length), exact !== undefined);
    } catch (err) {
      throw new WebdaError.BadRequest(`${name}: ${(err as Error).message}`);
    }
  }
}

/**
 * Api Key to use with hawk
 *
 * @WebdaModel
 */
export default class ApiKey extends OwnerModel {
  /**
   * Storage namespace: an application record holding the key of one of these does not prevent its creation
   */
  static StorageNamespace = "ApiKey";
  /** The save of a name must not bring a replaced secret back */
  static WriteProtectedAttributes: readonly string[] = ["__secret"];
  /**
   * Create a new ApiKey
   * @param data - initial data
   */
  constructor(data?: Partial<ApiKey>) {
    super();
    Object.assign(this, data);
  }

  /**
   * Friendly user name of the key
   */
  name: string;
  /**
   * Retriction on URL to apply to the key
   *
   * Split per method, each item of the array contains a regexp that must match the whole url used, its query
   * string included. At most 16 per method, see {@link ApiKey.checkRestrictions}
   */
  permissions?: Partial<Record<"GET" | "PUT" | "DELETE" | "POST" | "OPTIONS", string[]>>;
  /**
   * Algorithm to use with hawk
   */
  algorithm: string = "sha256";
  /**
   * Secret that will stay within server
   * @serverOnly
   */
  __secret: string;
  /**
   * Authorize those origins only: an origin as browsers send it (`https://app.example.com`), compared exactly, or
   * a regexp that must match the whole origin, prefixed with `regexp://`. At most 16, see
   * {@link ApiKey.checkRestrictions}
   *
   * A browser page of one of them may call the API with the key, never with the cookies of its visitor
   */
  origins?: string[];

  /**
   * If defined the key is only usable from these ips: IPv4 or IPv6 addresses, or subnets (`10.0.0.0/8`)
   *
   * Support of DNS is not yet ready
   */
  whitelist?: string[];

  /**
   * Whether the owner has a user object: the key then ends with it
   * @readOnly
   */
  hadUser?: boolean;

  /**
   * @override
   * @returns the owner, and whether it has a user object
   */
  static getProtectedAttributes(): string[] {
    return [...super.getProtectedAttributes(), "hadUser"];
  }

  /**
   * @override
   * @param context - the caller, who becomes the owner
   */
  prepareCreate(context: IOperationContext): void {
    super.prepareCreate(context);
    this.hadUser = context?.getSession?.()?.hadUser;
  }

  /**
   * Check the restrictions of a key before they are stored: a refused one would make the key match nothing
   *
   * A pattern is evaluated in a time proportional to the origin or the URL: it has at most 512 characters, no
   * backreference, lookahead, lookbehind nor word boundary, and its bounded repetitions are limited. A test that
   * still costs too much on a request is given up, and does not match
   * @param data - the key, or the attributes written to it
   * @param data.origins - the origins
   * @param data.permissions - the permissions
   * @param data.whitelist - the addresses
   * @throws BadRequest with what is refused and why
   */
  static checkRestrictions(data: { origins?: unknown; permissions?: unknown; whitelist?: unknown }): void {
    const { origins, permissions, whitelist } = data ?? {};
    if (origins !== undefined && origins !== null) {
      checkPatterns("origins", origins, PATTERN_PREFIX, origin => {
        let parsed: string | undefined;
        try {
          parsed = new URL(origin).origin;
        } catch {
          // Reported below
        }
        if (parsed !== origin) {
          throw new WebdaError.BadRequest(
            `origins: '${origin}' is not an origin as browsers send it (https://app.example.com, without path ` +
              `nor default port); prefix a regular expression with ${PATTERN_PREFIX}`
          );
        }
      });
    }
    if (permissions !== undefined && permissions !== null) {
      if (typeof permissions !== "object" || Array.isArray(permissions)) {
        throw new WebdaError.BadRequest("permissions must be an object of patterns by method");
      }
      for (const [method, patterns] of Object.entries(permissions)) {
        if (!METHODS.includes(method)) {
          throw new WebdaError.BadRequest(`permissions: unknown method '${method}' (${METHODS.join(", ")})`);
        }
        checkPatterns(`permissions.${method}`, patterns);
      }
    }
    if (whitelist !== undefined && whitelist !== null) {
      if (!Array.isArray(whitelist) || whitelist.some(entry => typeof entry !== "string")) {
        throw new WebdaError.BadRequest("whitelist must be a list of strings");
      }
      for (const entry of whitelist as string[]) {
        try {
          createChecker([toSubnet(entry)]);
        } catch {
          throw new WebdaError.BadRequest(`whitelist: '${entry}' is not an address nor a subnet`);
        }
      }
    }
  }

  /**
   * Formatting structure needed for Hawk credentials
   * @returns the hawk credentials {id,key,algorithm}
   */
  toHawkCredentials(): HawkCredentials {
    return {
      id: this.uuid,
      key: this.__secret,
      algorithm: this.algorithm
    };
  }

  /**
   * Generate secret for key
   * @returns the secret
   */
  generateSecret(): string {
    const supplied: unknown = Reflect.get(this, "secret");
    if (supplied !== undefined && supplied !== null && typeof supplied !== "string") {
      throw new WebdaError.BadRequest("Secret must be a string");
    }
    const secret = supplied || randomBytes(64).toString("base64").replace(/=/g, "");
    Reflect.deleteProperty(this, "secret");
    return secret;
  }

  /**
   * @override
   * @param ctx - the operation context
   * @param action - the action
   * @returns true or the reason of refusal
   */
  async canAct(ctx: IOperationContext, action: string): Promise<string | boolean> {
    // Add secret generation if not provided by input
    if (action === "create" && this.uuid !== "origins") {
      this.__secret ??= this.generateSecret();
      if (this.__secret.length < 32) {
        throw new WebdaError.BadRequest("Secret too short");
      }
    }
    return super.canAct(ctx, action);
  }

  /**
   * Check origin masks, and returns TRUE when at least one pattern is matching to this context's origin
   * @param ctx - the http context
   * @returns TRUE if this origin is authorized with the current key
   */
  checkOrigin(ctx: HttpContext): boolean {
    const origin = ctx.getUniqueHeader("origin", "");
    if (!this.origins || !this.origins.length) {
      // There is no origin contraints
      return true;
    }

    // An origin is compared exactly, like a preflight does, unless it is written as a pattern
    return this.origins.some(entry =>
      entry.startsWith(PATTERN_PREFIX)
        ? matchesKeyPattern(entry.substring(PATTERN_PREFIX.length), origin, true)
        : entry === origin
    );
  }

  /**
   * Authorize access depending origin, method and permissions allowed
   * @param context - the request context
   * @returns TRUE if all key's contraints are authorized
   */
  canRequest(context: WebContext): boolean {
    const ctx = context.getHttpContext();
    if (!this.checkOrigin(ctx)) {
      return false;
    }
    // Check ip whitelist
    if (this.whitelist) {
      let checker = checkers.get(this);
      if (!checker) {
        checker = createChecker(this.whitelist.map(toSubnet));
        checkers.set(this, checker);
      }
      if (!checker(ctx.getClientIp())) {
        return false;
      }
    }
    if (!this.permissions) {
      return true;
    }
    let method = ctx.getMethod();
    if (method === "PATCH") {
      method = "PUT";
    }
    const permissions = this.permissions[method];
    if (!permissions) {
      return false;
    }
    const url = ctx.getUrl();
    return permissions.some(pattern => matchesKeyPattern(pattern, url));
  }

  /**
   * Whether the owner of the key was deleted. An owner that was never seen is the one of an application without user
   * objects: the key goes on
   * @returns true when the key must be refused
   */
  async isOwnerGone(): Promise<boolean> {
    const owner = this._user?.toString();
    if (!owner) return false;
    const user = await runAsSystem(() => useUserResolver().resolve(owner));
    if (user && !this.hadUser) {
      await runAsSystem(() => (this.ref() as any).setAttribute("hadUser", true));
    }
    return !user && this.hadUser === true;
  }

  /**
   * Update the origins in the registry
   */
  async updateOrigins() {
    if (this.origins !== undefined && this.origins.length > 0) {
      await useRegistry().put(ORIGINS_REGISTRY_ENTRY, {
        [`key_${this.uuid}`]: {
          statics: this.origins.filter((l: string) => !l.startsWith(PATTERN_PREFIX)),
          patterns: this.origins
            .filter((l: string) => l.startsWith(PATTERN_PREFIX))
            .map((l: string) => l.substring(PATTERN_PREFIX.length))
        }
      });
    } else if (await useRegistry().exists(ORIGINS_REGISTRY_ENTRY)) {
      await useRegistry().removeAttribute(ORIGINS_REGISTRY_ENTRY, `key_${this.uuid}`);
    }
  }
}

export { ApiKey };
