import { useContext } from "../contexts/execution.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { useModelId } from "../application/hooks.js";
import { isKeptOnServer, type Session, type SessionCacheEntry } from "../session/session.js";
import { CacheMap, type CacheOptions, CacheStorage, createCacheAnnotation, ProcessCache } from "@webda/cache";

/**
 * Whether a value comes back the same from JSON, as the store of a session writes it
 * @param value - the value
 * @returns true for null, booleans, finite numbers, strings, and the arrays and plain objects made of them
 */
function isPlain(value: any): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isPlain);
  if (typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.values(value).every(isPlain);
}

/**
 * The name an object keeps from one request to the next, on every instance
 * @param instance - the object a cached method is called on
 * @returns `service:<name>` for a service, `model:<id>:<key>` for a model, the object itself otherwise
 */
function sessionCacheKey(instance: any): any {
  if (typeof instance?.getName === "function" && instance.parameters !== undefined) {
    return `service:${instance.getName()}`;
  }
  const model = typeof instance?.getUUID === "function" ? useModelId(instance) : undefined;
  return model ? `model:${model}:${instance.getUUID()}` : instance;
}

/** The results of one object, written to the session each time they change */
class SessionCacheStorage extends CacheStorage {
  /** Called after each change */
  onChange?: () => void;

  /** @override */
  setCachedMethod(key: string, args: any[], value: any, ttl?: number) {
    super.setCachedMethod(key, args, value, ttl);
    this.onChange?.();
  }

  /** @override */
  deleteCachedMethod(key: string) {
    super.deleteCachedMethod(key);
    this.onChange?.();
  }
}

/**
 * The cache of a session
 *
 * It lasts the request. What is called on an object with a name ({@link sessionCacheKey}) and returns plain data is
 * also written to the session of a logged in user, when the session is kept on the server: the next request finds it,
 * on any instance. It never goes to a session that lives in a cookie, that its user can read.
 */
class SessionCacheMap extends CacheMap<any> {
  /**
   * Start from what the session holds
   * @param session - the session
   * @param settings - the options of the annotation
   */
  constructor(
    protected session: Session,
    protected settings?: CacheOptions
  ) {
    super(settings);
    if (!this.persisted()) return;
    // A copy: the session gives its objects behind the proxy that tracks its changes
    const stored: NonNullable<Session["cache"]> = JSON.parse(JSON.stringify(session.cache ?? {}));
    for (const [name, entries] of Object.entries(stored)) {
      const storage = this.storageOf(name);
      Object.entries(entries).forEach(([key, entry]) => storage.set(key, { value: undefined, ...entry }));
    }
  }

  /**
   * Whether the results are written to the session
   * @returns true when the session takes the results
   */
  protected persisted(): boolean {
    return isKeptOnServer(this.session) && this.session.userId !== undefined;
  }

  /**
   * Get the results of an object, empty at first
   * @param target - the object, or its name
   * @returns its results
   */
  protected storageOf(target: any): SessionCacheStorage {
    let storage = this.get(target) as SessionCacheStorage;
    if (!storage) {
      storage = new SessionCacheStorage(this.settings);
      if (typeof target === "string") storage.onChange = () => this.write(target, storage);
      this.set(target, storage);
    }
    return storage;
  }

  /**
   * Write the results of an object to the session
   * @param name - the name of the object
   * @param storage - its results
   */
  protected write(name: string, storage: SessionCacheStorage): void {
    if (!this.persisted()) return;
    const entries: Record<string, SessionCacheEntry> = {};
    for (const [key, entry] of storage) {
      if (entry.value === undefined || isPlain(entry.value)) entries[key] = entry;
    }
    const cache = { ...this.session.cache, [name]: entries };
    if (Object.keys(entries).length === 0) delete cache[name];
    if (JSON.stringify(cache) === JSON.stringify(this.session.cache ?? {})) return;
    this.session.cache = cache;
  }

  /** @override */
  delete(target: any): boolean {
    const removed = super.delete(target);
    if (typeof target === "string") this.write(target, new SessionCacheStorage());
    return removed;
  }

  /** @override */
  setCachedMethod(target: any, key: string, args: any[], value: any, ttl?: number) {
    this.storageOf(target);
    super.setCachedMethod(target, key, args, value, ttl);
  }
}

/** The cache of each session of a request, with the user it was computed for */
const sessionCaches = new WeakMap<object, { caches: SessionCacheMap; userId?: string }>();
const sessionCacheOptions: CacheOptions = { classKeyGenerator: sessionCacheKey };

const SessionCache = createCacheAnnotation(() => {
  const session = useContext().getSession();
  let host = sessionCaches.get(session);
  if (!host || host.userId !== session.userId) {
    host = { caches: new SessionCacheMap(session, sessionCacheOptions), userId: session.userId };
    sessionCaches.set(session, host);
  }
  return host;
}, sessionCacheOptions);
const InstanceCache = createCacheAnnotation(() => useInstanceStorage());
const ContextCache = createCacheAnnotation(() => useContext());

export { SessionCache, InstanceCache, ContextCache, ProcessCache };
