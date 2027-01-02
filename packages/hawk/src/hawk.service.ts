import {
  CORSFilter,
  CryptoService,
  Inject,
  RequestFilter,
  Service,
  ServiceParameters,
  WebContext,
  WebdaError,
  createModel,
  runAsSystem,
  useCoreEvents,
  useDynamicService,
  useModelInPlaceOf,
  useRegistry,
  useRepository
} from "@webda/core";
import { CacheStorage } from "@webda/cache";
import { createHash, randomBytes } from "node:crypto";
import * as Hawk from "hawk";
import { ApiKey } from "./apikey.model.js";
import { MAX_ORIGIN_LENGTH, ORIGINS_REGISTRY_ENTRY, matchesKeyPattern, type HawkCredentials } from "./credentials.js";
import { HawkNonce } from "./hawknonce.model.js";

/** How long an instance uses its copy of the allowed origins before reading them again (ms) */
const ORIGINS_TTL = 10_000;

export { compileKeyPattern, type HawkCredentials } from "./credentials.js";

/**
 * Contains the hawk context
 */
export interface HawkContext {
  /**
   * Artifacts
   */
  artifacts: any;
  /**
   * Credentials
   */
  credentials: any;
}
/**
 * Hawk service parameters
 */
export class HawkServiceParameters extends ServiceParameters {
  /**
   * Key model
   */
  keyModel?: string;
  /**
   * If specified will verify the signature match the key store in session
   */
  dynamicSessionKey?: string;
  /**
   * redirect endpoint
   */
  redirectUrl?: string;
  /**
   * Allowed redirection with CSRF
   * @default []
   */
  redirectUris: string[];
  /**
   * Permitted clock skew of the request timestamps, in seconds, on each side of the server time
   * @default 60
   */
  timestampSkewSec?: number;
  /**
   * Maximum number of request nonces remembered to reject replays
   *
   * The cache is in memory: each instance of a multi-instance deployment only knows its own nonces,
   * so a request replayed on another instance within the clock skew is not detected: set `nonceModel` there.
   * Once full, the oldest nonces are forgotten first. Not used with `nonceModel`.
   * @default 100000
   */
  nonceCacheSize?: number;
  /**
   * Model storing the nonces, `Webda/HawkNonce`: a request is then accepted once by all the instances sharing its
   * store, and after a restart. Each request writes one record, and is refused when the store fails
   */
  nonceModel?: string;
  /**
   * Most API keys one owner can have, 0 for no limit: the creation of the next one is refused with `400`
   *
   * A preflight is answered before anything is authenticated, from the origins of every key: the patterns among them
   * are all tested, so their number is what a preflight costs at most.
   * @default 20
   */
  maxKeysPerOwner?: number;
}

/**
 * Verify signature and sign server
 *
 * Implementation of hawk protocol
 * https://github.com/mozilla/hawk#readme
 *
 * @WebdaModda Hawk
 */
export default class HawkService<T extends HawkServiceParameters = HawkServiceParameters>
  extends Service<T>
  implements RequestFilter<WebContext>, CORSFilter<WebContext>
{
  /**
   * Registry entry
   */
  static RegistryEntry = ORIGINS_REGISTRY_ENTRY;
  /**
   * The origins of the keys are written by their owners: a page of one of them may call the API with a key, not with
   * the cookies of its visitor
   */
  readonly allowCredentials = false;
  /**
   * CryptoService
   */
  @Inject("CryptoService")
  protected cryptoService: CryptoService;
  /**
   * Model to use for apikey
   */
  model?: typeof ApiKey;
  /**
   * Listeners to remove on stop
   */
  protected unsubscribers: (() => void)[] = [];
  /**
   * Nonces already used within the clock skew window
   */
  protected nonces: CacheStorage;
  /**
   * Model storing the nonces, undefined to keep them in memory
   */
  protected nonceModel?: typeof HawkNonce;
  /**
   * Periodic removal of the expired nonces
   */
  protected sweepTimer?: ReturnType<typeof setInterval>;
  /**
   * Clock skew the nonce cache was built for, in seconds
   */
  protected skew?: number;
  /**
   * Timestamps, in seconds, held to a smaller skew: the ones up to `until`, whose nonce was kept for `skew` only
   */
  protected narrowed?: { skew: number; until: number };
  /**
   * Removes the listeners of the keys
   */
  protected unsubscribeKeys?: () => void;
  /**
   * Copy of the origins registry entry, with the origins of all its keys: the exact ones, and each pattern once
   */
  protected origins?: { value: any; until: number; statics: Set<string>; patterns: string[] };

  /**
   * Retrieve the hawk credentials of an api key, read on each request: a replaced secret is refused at once
   * @param id - the api key id
   * @returns the hawk credentials
   */
  async getApiKey(id: string): Promise<HawkCredentials> {
    if (!this.model) {
      throw new WebdaError.Forbidden("API key model is not configured");
    }
    return (await this.model.ref(id).get()).toHawkCredentials();
  }

  /**
   * Return information for hawk
   * @param context - the request context
   * @returns the hawk request
   */
  async getHawkRequest(context: WebContext) {
    const http = context.getHttpContext();
    return {
      method: http.getMethod(),
      url: http.getUrl(),
      host: http.getHostName(),
      port: http.getPortNumber(),
      authorization: http.getUniqueHeader("authorization"),
      payload: (await http.getRawBody()) || Buffer.alloc(0),
      contentType: http.getUniqueHeader("content-type") || ""
    };
  }

  /**
   * Reject a nonce already used by the same credentials within the clock skew window
   *
   * Used as Hawk `nonceFunc`: it is called once the MAC is verified, so only key holders fill the cache
   * @param id - the credentials id
   * @param key - the credentials key, so that sessions sharing the `session` id do not collide
   * @param nonce - the request nonce
   * @param ts - the request timestamp
   * @throws Error if the nonce was already used, or cannot be stored
   */
  async checkNonce(id: string, key: string, nonce: string, ts: string): Promise<void> {
    const entry = createHash("sha256")
      .update(JSON.stringify([id, key, nonce, ts]))
      .digest("hex");
    const seconds = Number(ts);
    // Refused by the skew its nonce was kept for: the nonce may be forgotten
    if (this.narrowed && seconds <= this.narrowed.until && seconds < Date.now() / 1000 - this.narrowed.skew) {
      throw new WebdaError.CodeError("HAWK_ERROR", "Stale timestamp");
    }
    if (this.nonceModel) {
      // A create refuses an existing key: one instance wins. The margin over the replay window covers the
      // difference between the clocks of the instances
      const expiresAt = Date.now() + this.parameters.timestampSkewSec! * 3000;
      try {
        await createModel(Object.assign(new this.nonceModel(), { uuid: entry, expiresAt }));
      } catch (err) {
        if (!(err instanceof WebdaError.Conflict)) this.log("ERROR", "Cannot store a Hawk nonce, request refused", err);
        throw err;
      }
      return;
    }
    if (this.nonces.hasCachedMethod(entry)) {
      throw new WebdaError.CodeError("HAWK_ERROR", "Nonce already used");
    }
    this.nonces.setCachedMethod(entry, [], true);
  }

  /**
   * Authenticate a Hawk request, verifying its payload hash and rejecting replays
   *
   * A request with a body must carry a payload hash matching the body.
   * A request without body may omit the hash; if it carries one it must be the hash of an empty payload.
   * @param request - the hawk request
   * @param credentialsFunc - resolve the credentials of an id
   * @returns the hawk credentials and artifacts
   */
  async authenticate(
    request: Awaited<ReturnType<HawkService["getHawkRequest"]>>,
    credentialsFunc: (id: string) => Promise<HawkCredentials>
  ): Promise<HawkContext> {
    let id = "";
    const hasBody = request.payload.length > 0;
    const result = await Hawk.server.authenticate(
      request,
      credentialId => {
        id = credentialId;
        return credentialsFunc(credentialId);
      },
      {
        timestampSkewSec: this.parameters.timestampSkewSec,
        // Passing the payload makes Hawk require the hash and verify it
        ...(hasBody ? { payload: request.payload } : {}),
        nonceFunc: async (key, nonce, ts) => this.checkNonce(id, key, nonce, ts)
      }
    );
    if (!hasBody && result.artifacts.hash) {
      Hawk.server.authenticatePayload("", result.credentials, result.artifacts, request.contentType);
    }
    return result;
  }

  /**
   * Remove the expired nonces from the store
   * @returns number of removed nonces
   */
  async sweepNonces(): Promise<number> {
    let removed = 0;
    for await (const nonce of this.nonceModel!.iterate("expiresAt < ?", [Date.now()])) {
      await nonce.ref().delete();
      removed++;
    }
    return removed;
  }

  /**
   * Create the nonce cache
   * @returns this
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => this.useReplayWindow(params));
    // Solution to get an CSRF token
    this.parameters.with(({ redirectUrl }) => {
      if (!redirectUrl) return;
      const url = redirectUrl + "{?url}";
      this.addRoute(url, ["GET"], this._redirect);
      return () => {
        const router = useDynamicService<any>("Router");
        (router?.getRoutes()[router.getFinalUrl(url)] ?? [])
          .filter((route: { executor: string }) => route.executor === this.getName())
          .forEach((route: object) => router.removeRoute(url, route));
      };
    });
    return this;
  }

  /**
   * Build the nonce cache and the removal of the stored nonces for a clock skew
   *
   * The nonces already seen are kept, and a timestamp that the former skew refused stays refused when the skew grows:
   * its nonce may be forgotten already.
   * @param params - the parameters
   * @param params.timestampSkewSec - the `timestampSkewSec` parameter
   * @param params.nonceCacheSize - the `nonceCacheSize` parameter
   * @throws FatalInitError when the skew or the size of the cache cannot protect from a replay
   */
  protected useReplayWindow({ timestampSkewSec: skew, nonceCacheSize }: T): void {
    if (typeof skew !== "number" || !Number.isFinite(skew) || skew <= 0) {
      throw new WebdaError.FatalInitError(`${this.getName()}: 'timestampSkewSec' must be a positive number of seconds`);
    }
    if (typeof nonceCacheSize !== "number" || !(nonceCacheSize >= 0)) {
      throw new WebdaError.FatalInitError(`${this.getName()}: 'nonceCacheSize' must not be negative`);
    }
    const former = this.nonces;
    const formerSkew = this.skew ?? skew;
    // A nonce can be replayed as long as its timestamp is within the skew, on either side of the server time
    this.nonces = new CacheStorage({ ttl: skew * 2000, maxSize: nonceCacheSize });
    for (const [entry, seen] of [...(former ?? [])].slice(-nonceCacheSize)) {
      this.nonces.set(entry, { ...seen, ttl: seen.ttl ?? formerSkew * 2000 });
    }
    if (skew > formerSkew) {
      this.narrowed = {
        skew: Math.min(formerSkew, this.narrowed?.skew ?? formerSkew),
        until: Date.now() / 1000 + formerSkew
      };
    }
    this.skew = skew;
    this.scheduleSweep(skew);
  }

  /**
   * Remove the expired nonces from the store at the pace of the clock skew
   * @param skew - the clock skew, in seconds
   */
  protected scheduleSweep(skew: number): void {
    clearInterval(this.sweepTimer);
    if (!this.nonceModel) return;
    this.sweepTimer = setInterval(
      () => this.sweepNonces().catch(err => this.log("WARN", "Hawk nonce sweep failed", err)),
      skew * 3000
    );
    this.sweepTimer.unref();
  }

  /**
   * Use the model of the API keys, and keep the origins registry in sync with its keys
   * @param params - the parameters
   * @param params.keyModel - the `keyModel` parameter
   * @param params.dynamicSessionKey - the `dynamicSessionKey` parameter
   * @returns what removes the listeners of the keys
   * @throws FatalInitError without a model nor a dynamic session key
   */
  protected useKeys({ keyModel, dynamicSessionKey }: T): () => void {
    let model: typeof ApiKey | undefined;
    try {
      model = keyModel ? <any>useModelInPlaceOf(keyModel, ApiKey) : undefined;
    } catch (err) {
      throw new WebdaError.FatalInitError(`${this.getName()}: ${(err as Error).message}`, { cause: err });
    }
    if (!model && !dynamicSessionKey) {
      throw new WebdaError.FatalInitError(
        `${this.getName()}: Model must exists or dynamic session key must be defined`
      );
    }
    this.model = model;
    this.origins = undefined;
    this.unsubscribeKeys = () => {};
    if (model) {
      // The inherited model event marker is optional; describe the repository events used here explicitly.
      /**
       * Key event type definition
       */
      type KeyEvent = "Create" | "Update" | "Patch" | "Created" | "Updated" | "Patched" | "Deleted";
      /**
       * Key listener type definition
       */
      type KeyListener = (event: { object_id?: any; object?: ApiKey }) => Promise<void>;
      const repo = useRepository(model) as {
        on(event: KeyEvent, listener: KeyListener): void;
        off(event: KeyEvent, listener: KeyListener): void;
      };
      const update: KeyListener = async ({ object }) => {
        await object?.updateOrigins();
        this.origins = undefined;
      };
      const remove: KeyListener = async ({ object_id }) => {
        if (await useRegistry().exists(HawkService.RegistryEntry)) {
          await useRegistry().removeAttribute(HawkService.RegistryEntry, `key_${object_id}`);
        }
        this.origins = undefined;
      };
      // Refuses the write of a key whose restrictions cannot be evaluated
      const check: KeyListener = async ({ object }) => model.checkRestrictions(object!);
      const create: KeyListener = async event => {
        await check(event);
        await this.checkKeysOf(event.object!);
      };
      repo.on("Create", create);
      repo.on("Update", check);
      repo.on("Patch", check);
      repo.on("Created", update);
      repo.on("Updated", update);
      repo.on("Patched", update);
      repo.on("Deleted", remove);
      this.unsubscribeKeys = () => {
        repo.off("Create", create);
        repo.off("Update", check);
        repo.off("Patch", check);
        repo.off("Created", update);
        repo.off("Updated", update);
        repo.off("Patched", update);
        repo.off("Deleted", remove);
      };
    }
    return () => this.unsubscribeKeys?.();
  }

  /**
   * Refuse the creation of a key when its owner already has `maxKeysPerOwner` of them
   * @param key - the key to create
   * @throws BadRequest when the owner has all its keys
   */
  protected async checkKeysOf(key: ApiKey): Promise<void> {
    const limit = this.parameters.maxKeysPerOwner;
    const owner = key._user?.toString();
    if (!limit || !owner) return;
    await runAsSystem(async () => {
      let count = 0;
      for await (const _ of this.model!.iterate("_user = ?", [owner])) {
        if (++count >= limit) {
          throw new WebdaError.BadRequest(`An owner has at most ${limit} API keys: delete one to create another`);
        }
      }
    });
  }

  /**
   * Add the Request listeners
   * @returns this
   */
  async init(): Promise<this> {
    await super.init();
    this.unsubscribers.splice(0).forEach(unsubscribe => unsubscribe());
    try {
      this.nonceModel = this.parameters.nonceModel
        ? useModelInPlaceOf(this.parameters.nonceModel, HawkNonce)
        : undefined;
    } catch (err) {
      throw new WebdaError.FatalInitError(`${this.getName()}: ${(err as Error).message}`, { cause: err });
    }
    // init() runs again after a failure: the keys are followed once
    if (!this.unsubscribeKeys) {
      this.parameters.with(params => this.useKeys(params));
    }
    if (this.nonceModel) {
      await this.sweepNonces().catch(err => this.log("WARN", "Hawk nonce sweep failed", err));
      this.scheduleSweep(this.skew!);
    } else {
      this.log("INFO", "Hawk nonces are kept in memory: set 'nonceModel' to reject a replay on another instance");
    }
    if (this.model) {
      // Make sure origins exist
      await this.getOrigins();
    }

    // Manage hawk server signature
    this.unsubscribers.push(useCoreEvents("Webda.Result", ({ context }) => this.signResponse(<WebContext>context)));
    return this;
  }

  /**
   * Remove listeners
   */
  async stop(): Promise<void> {
    clearInterval(this.sweepTimer);
    this.unsubscribers.forEach(u => u());
    this.unsubscribers = [];
    this.unsubscribeKeys?.();
    this.unsubscribeKeys = undefined;
    await super.stop();
  }

  /**
   * Add the hawk server signature to the response
   * @param context - the request context
   */
  signResponse(context: WebContext) {
    try {
      // Flushed headers
      if (context.hasFlushedHeaders()) {
        return;
      }
      const headers = context.getResponseHeaders();
      const contentType = String(headers["Content-Type"] || headers["content-type"] || "application/json");
      // Send current time to be able to detect any time synchronization issue
      context.setHeader("x-server-time", Date.now());

      const hawkContext = context.getExtension<HawkContext>("hawk");
      if (hawkContext === undefined) {
        return;
      }
      const header = Hawk.server.header(hawkContext.credentials, hawkContext.artifacts, {
        // Always sign a payload hash, an empty one included, so that a client can detect an injected body
        payload: context.getResponseBody() || "",
        contentType
      });
      // LambdaServer behave a bit different
      context.setHeader("Server-Authorization", header);
    } catch (err) {
      this.log("TRACE", `Hawk init failed : '${err instanceof Error ? err.message : String(err)}'`);
    }
  }

  /**
   * Redirect with a CSRF
   * @param context - the request context
   * @returns the redirect
   */
  async _redirect(context: WebContext) {
    return this.redirectWithCSRF(context, context.getParameters().url);
  }

  /**
   * Redirect to a website with CSRF
   * @param context - the request context
   * @param url - the url to redirect to
   */
  async redirectWithCSRF(context: WebContext, url: string) {
    if (typeof url !== "string" || !URL.canParse(url)) {
      throw new WebdaError.Forbidden("Invalid redirect");
    }
    const updatedUrl = new URL(url);
    const isAllowed = this.parameters.redirectUris.some(u => {
      const allowed = new URL(u);
      return `${updatedUrl.origin}${updatedUrl.pathname}/`.startsWith(
        `${allowed.origin}${allowed.pathname.replace(/\/?$/, "/")}`
      );
    });
    if (!isAllowed) {
      throw new WebdaError.Forbidden("Invalid redirect");
    }
    const sessionKey = this.parameters.dynamicSessionKey;
    if (!sessionKey) {
      throw new WebdaError.Forbidden("Dynamic session key is not configured");
    }
    const session = context.getSession();
    let secret: unknown = Reflect.get(session, sessionKey);
    // A secret bound to a key the CryptoService retired is replaced
    if (
      secret === undefined ||
      secret === null ||
      (typeof secret === "string" && !(await this.cryptoService.checkKey(secret.split(".")[0])))
    ) {
      secret = `${this.cryptoService.current}.${randomBytes(16).toString("base64")}`;
      Reflect.set(session, sessionKey, secret);
    }
    if (typeof secret !== "string") {
      throw new WebdaError.Forbidden("Invalid session key");
    }
    const [key, data] = secret.split(".");
    updatedUrl.searchParams.set("csrf", await this.cryptoService.hmac(data, key));
    context.redirect(updatedUrl.toString());
  }

  /**
   * Get the origins registry entry, creating it if needed; a copy is kept for {@link ORIGINS_TTL}, until a key is
   * changed on this instance
   * @returns the origins
   */
  async getOrigins(): Promise<any> {
    if (!this.origins || this.origins.until <= Date.now()) {
      const value = await this.loadOrigins();
      const keys = Object.keys(value || {})
        .filter(name => name.startsWith("key_"))
        .map(name => value[name]);
      this.origins = {
        value,
        until: Date.now() + ORIGINS_TTL,
        statics: new Set(keys.flatMap(key => key.statics)),
        patterns: [...new Set<string>(keys.flatMap(key => key.patterns))]
      };
    }
    return this.origins.value;
  }

  /**
   * Read the origins registry entry, creating it if needed
   * @returns the origins
   */
  protected async loadOrigins(): Promise<any> {
    const registry = useRegistry();
    if (await registry.exists(HawkService.RegistryEntry)) {
      return registry.get(HawkService.RegistryEntry);
    }
    if (this.model) {
      return registry.put(HawkService.RegistryEntry, {});
    }
    return undefined;
  }

  /**
   * Check if an origin is allowed by any key
   *
   * Nothing is authenticated yet: an exact origin is found at once whatever the number of keys, and each pattern of
   * the keys is tested once, on an origin of a limited length and for a limited number of steps
   * @param origin - the request origin
   * @returns true if allowed
   */
  async checkOPTIONS(origin: string) {
    if (origin.length > MAX_ORIGIN_LENGTH) {
      return false;
    }
    await this.getOrigins();
    const { statics, patterns } = this.origins!;
    return statics.has(origin) || patterns.some(pattern => matchesKeyPattern(pattern, origin, true));
  }

  /**
   * Stricly parse the request's attributes and then approve or reject
   * @param context - the request context
   * @returns true if the request is allowed
   */
  async checkRequest(context: WebContext): Promise<boolean> {
    // Authorize the options
    if (context.getHttpContext().getMethod() === "OPTIONS") {
      return this.checkOPTIONS(context.getHttpContext().getUniqueHeader("origin") || "");
    }

    // Only check Hawk
    const authorization = context.getHttpContext().getUniqueHeader("authorization");
    if (!authorization || !authorization.startsWith("Hawk ")) {
      return false;
    }

    // Already accepted by the CORS part: a second check would see its own nonce as a replay
    if (context.getExtension("HawkReviewed")) {
      return true;
    }
    const hawkRequest = await this.getHawkRequest(context);
    // Specific dynamic session checks (useful for CSRF token)
    if (this.parameters.dynamicSessionKey && authorization.startsWith('Hawk id="session"')) {
      try {
        const secret: unknown = Reflect.get(context.getSession(), this.parameters.dynamicSessionKey);
        if (typeof secret !== "string" || !secret) {
          throw new WebdaError.Forbidden("No session key");
        }
        const [key, data] = secret.split(".");
        context.setExtension(
          "hawk",
          await this.authenticate(hawkRequest, async () => ({
            id: "session",
            key: await this.cryptoService.hmac(data, key),
            algorithm: "sha256"
          }))
        );
      } catch (err) {
        if (err instanceof WebdaError.Forbidden) {
          throw err;
        }
        // The reason names what the signature library compared: it stays in the logs
        this.log("TRACE", err);
        throw new WebdaError.Forbidden("Bad Hawk credentials");
      }
    } else if (this.model) {
      // We have an Api Key store
      try {
        context.setExtension("hawk", await this.authenticate(hawkRequest, this.getApiKey.bind(this)));
        const fullKey = await this.model.ref(context.getExtension<HawkContext>("hawk").credentials.id).get();
        if (!fullKey.canRequest(context)) {
          throw new WebdaError.Forbidden("Key not allowed to request");
        }
        if (await fullKey.isOwnerGone()) {
          throw new WebdaError.Forbidden("The owner of the key does not exist anymore");
        }
        // Signed with an API key: nothing a browser adds by itself, the router does not ask for an Origin
        context.setExtension("explicitCredentials", true);
      } catch (err) {
        this.log("TRACE", err);
        if (err instanceof WebdaError.Forbidden) {
          throw err;
        }
        throw new WebdaError.Forbidden("Bad Hawk credentials");
      }
    } else {
      return false;
    }
    context.setExtension("HawkReviewed", true);
    return true;
  }
}

export { HawkService };
