import { HttpContext, IOperationContext, OwnerModel, WebContext, WebdaError, useRegistry } from "@webda/core";
import { createChecker } from "is-in-subnet";
import { compileSafeAnchoredRegExp, ORIGINS_REGISTRY_ENTRY, type HawkCredentials } from "./credentials.js";
import { randomBytes } from "node:crypto";

/**
 * Subnet checkers per key, kept out of the model attributes
 */
const checkers = new WeakMap<ApiKey, (address: string) => boolean>();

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
   * Split per method, each item of the array contains
   * a regexp to validate the url used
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
   * Authorize those origins only (regexp)
   */
  origins?: string[];

  /**
   * If defined the key is only usable from these ips
   *
   * Support of DNS is not yet ready
   */
  whitelist?: string[];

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

    // Returns TRUE as soon as we found a matching authorized regexp
    for (const x in this.origins) {
      const pattern = compileSafeAnchoredRegExp(this.origins[x].replace(/^regexp:\/\//, ""));
      if (pattern && pattern.test(origin)) {
        return true;
      }
    }

    // Origins constraints are not validated
    return false;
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
        checker = createChecker(this.whitelist.map(c => (c.indexOf("/") < 0 ? `${c}/32` : c)));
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
    for (const pattern of permissions) {
      const regex = compileSafeAnchoredRegExp(pattern);
      if (regex && regex.test(ctx.getUrl())) {
        return true;
      }
    }
    return false;
  }

  /**
   * Update the origins in the registry
   */
  async updateOrigins() {
    if (this.origins !== undefined && this.origins.length > 0) {
      await useRegistry().put(ORIGINS_REGISTRY_ENTRY, {
        [`key_${this.uuid}`]: {
          statics: this.origins.filter((l: string) => !l.startsWith("regexp://")),
          patterns: this.origins.filter((l: string) => l.startsWith("regexp://")).map((l: string) => l.substring(9))
        }
      });
    } else if (await useRegistry().exists(ORIGINS_REGISTRY_ENTRY)) {
      await useRegistry().removeAttribute(ORIGINS_REGISTRY_ENTRY, `key_${this.uuid}`);
    }
  }
}

export { ApiKey };
