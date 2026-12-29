import { fingerprint } from "./protectedwrites.js";
import { WEBDA_STORAGE } from "./storable.js";

/** Objects read from a repository */
const loaded = new WeakSet<object>();
/** The tracker of each object that was asked for update */
const trackers = new WeakMap<object, Tracker>();
/** The object behind each view handed out by a tracker */
const raws = new WeakMap<object, object>();

/** Objects whose save in progress writes them whole, see {@link saveWhole} */
const wholes = new WeakSet<object>();

/** Where the generated hydration of a model keeps, in a behavior, the model that holds it */
const BEHAVIOR_PARENT = "__parent__";

/** Joins the segments of a path into the key of a map: no attribute name holds it */
const SEPARATOR = "\u0000";

/** A node of the tree of changed paths */
interface Mark {
  /** The value at this path is written whole */
  whole?: true;
  /** The changed paths below this one */
  children?: Map<string, Mark>;
}

/**
 * What an editable model has to write
 */
export interface ModelChanges {
  /**
   * The values to write by path: the segments of a nested path are joined with a dot, `undefined` removes the key
   */
  patch: Record<string, unknown>;
  /**
   * A changed attribute of the model has a dot in its name: no path can name it, the whole object is written
   */
  whole: boolean;
}

/**
 * Record a path in a tree of changed paths: what is below it is then part of it
 * @param root - the tree
 * @param path - the path
 */
function markPath(root: Mark, path: string[]): void {
  let node = root;
  for (const segment of path) {
    if (node.whole) return;
    node.children ??= new Map();
    if (!node.children.has(segment)) node.children.set(segment, {});
    node = node.children.get(segment)!;
  }
  node.whole = true;
  delete node.children;
}

/**
 * Whether paths go through a value: an object without class
 * @param value - the value
 * @returns true for an object literal
 */
function isPlain(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Whether a value is a list whose changes are recorded: an array that is not of a subclass
 * @param value - the value
 * @returns true for an array
 */
function isList(value: object): boolean {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype;
}

/**
 * Find the accessor that a write of a property goes through
 * @param target - the object
 * @param key - the property
 * @returns true when the property is an accessor, its own or inherited
 */
function isAccessor(target: object, key: PropertyKey): boolean {
  for (let holder: object | null = target; holder; holder = Object.getPrototypeOf(holder)) {
    const descriptor = Object.getOwnPropertyDescriptor(holder, key);
    if (descriptor) return !("value" in descriptor);
  }
  return false;
}

/**
 * Records what changes in an object through the views it hands out
 *
 * A view is a proxy of the object, or of an object literal or an array it holds, made when the code reads it. A write
 * through a view is recorded by path. The changes of a list are recorded as the list itself, and the values a proxy
 * cannot follow (`Date`, `Map`, `Set`, an object of a class) are compared with what they were when they were first
 * read.
 */
class Tracker {
  /** The editable view of the object */
  readonly proxy: any;
  /** The paths that changed since the last save */
  private marks: Mark = {};
  /** What the values that are compared held when they were read, by path */
  private snapshots = new Map<string, { path: string[]; print: string }>();
  /** The views handed out, by path */
  private views = new Map<string, { raw: object; proxy: object }>();

  /**
   * Follow an object
   * @param target - the object
   */
  constructor(readonly target: object) {
    this.proxy = this.view(target, []);
    // A behavior changes itself without being read through the view: what it holds now is what the save compares
    for (const name of new Set([...Object.keys(target), ...Object.keys((target as any)[WEBDA_STORAGE] ?? {})])) {
      const value = (target as any)[name];
      if (value !== null && typeof value === "object" && value[WEBDA_STORAGE]?.[BEHAVIOR_PARENT]) {
        this.snapshot([name]);
      }
    }
  }

  /**
   * Record that the value at a path changed
   * @param path - the path
   */
  mark(path: string[]): void {
    markPath(this.marks, path);
  }

  /**
   * Record that the value at a path changed, for a caller that may take it back
   * @param path - the path
   * @returns a function that forgets the change, unless it was already recorded
   */
  markUntil(path: string[]): () => void {
    let node: Mark | undefined = this.marks;
    for (const segment of path) {
      node = node?.whole ? node : node?.children?.get(segment);
    }
    if (node?.whole) return () => {};
    this.mark(path);
    return () => {
      let holder: Mark | undefined = this.marks;
      for (const segment of path.slice(0, -1)) {
        holder = holder?.children?.get(segment);
      }
      if (path.length && holder?.children?.get(path.at(-1)!)?.whole) holder.children.delete(path.at(-1)!);
    };
  }

  /**
   * Read the value at a path of the object, without going through a view
   * @param path - the path
   * @returns the value, undefined when a key of the path is missing
   */
  private valueAt(path: string[]): unknown {
    let value: any = this.target;
    for (const [depth, segment] of path.entries()) {
      if (value === null || typeof value !== "object") return undefined;
      // The attributes of a model may be accessors of its class
      if (depth > 0 && !Object.hasOwn(value, segment)) return undefined;
      value = value[segment];
    }
    return value;
  }

  /**
   * Remember what a value holds, to find at the next save whether it was changed in place
   * @param path - the path of the value
   */
  private snapshot(path: string[]): void {
    const id = path.join(SEPARATOR);
    if (!this.snapshots.has(id)) {
      this.snapshots.set(id, { path, print: fingerprint(this.valueAt(path)) });
    }
  }

  /**
   * Give what the code gets when it reads an object held by the tracked one
   * @param value - the object read
   * @param path - its path
   * @param list - the path of the list that holds it, if any
   * @returns a view of an object literal or an array, the value itself otherwise
   */
  private child(value: object, path: string[], list?: string[]): unknown {
    if (isPlain(value)) return this.view(value, path, list);
    if (isList(value)) return this.view(value, path, list ?? path);
    this.snapshot(list ?? path);
    return value;
  }

  /**
   * Get the view of an object
   * @param raw - the object
   * @param path - its path in the tracked object
   * @param list - the path of the list that holds it, if any: every change below is a change of the list
   * @returns the view
   */
  private view(raw: object, path: string[], list?: string[]): object {
    const id = path.join(SEPARATOR);
    const known = this.views.get(id);
    if (known?.raw === raw) return known.proxy;
    const root = path.length === 0;
    const proxy = new Proxy(raw, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver);
        if (typeof key === "symbol" || value === null || typeof value !== "object") return value;
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (descriptor && !descriptor.configurable && !descriptor.writable && "value" in descriptor) {
          // A proxy must answer the value of a constant
          return value;
        }
        return this.child(value, [...path, key], list);
      },
      set: (target, key, value, receiver) => {
        value = rawOf(value);
        if (typeof key === "symbol") {
          // The symbols of a model hold what the framework keeps about it
          if (!root) this.mark(list ?? path);
          return Reflect.set(target, key, value, receiver);
        }
        const existed = key in target;
        const accessor = isAccessor(target, key);
        const before = accessor ? undefined : Reflect.get(target, key, receiver);
        if (!Reflect.set(target, key, value, receiver)) return false;
        if (accessor) {
          // An accessor of the class of a model is stored only when it keeps its value in the storage of the model:
          // what another one writes is recorded by its own assignments
          if (!root || key in ((target as any)[WEBDA_STORAGE] ?? {})) this.mark(list ?? [...path, key]);
          return true;
        }
        const same = existed && Object.is(before, value) && (value === null || typeof value !== "object");
        if (!same) this.mark(list ?? [...path, key]);
        return true;
      },
      deleteProperty: (target, key) => {
        const existed = Object.hasOwn(target, key);
        if (!Reflect.deleteProperty(target, key)) return false;
        if (existed && (typeof key !== "symbol" || !root)) {
          this.mark(list ?? (typeof key === "symbol" ? path : [...path, key]));
        }
        return true;
      }
    });
    raws.set(proxy, raw);
    this.views.set(id, { raw, proxy });
    return proxy;
  }

  /**
   * Record the values that were changed in place since they were read
   */
  private compare(): void {
    for (const { path, print } of this.snapshots.values()) {
      if (fingerprint(this.valueAt(path)) !== print) this.mark(path);
    }
  }

  /**
   * Get what has to be written
   * @returns the changes
   */
  changes(): ModelChanges {
    this.compare();
    const paths: string[][] = [];
    const collect = (node: Mark, path: string[]) => {
      if (node.whole) paths.push(path);
      node.children?.forEach((child, segment) => collect(child, [...path, segment]));
    };
    collect(this.marks, []);
    // A key with a dot is written through the attribute that holds it; two paths may then end as the same one
    const written: Mark = {};
    let whole = false;
    for (const path of paths) {
      const dotted = path.findIndex(segment => segment === "" || segment.includes("."));
      if (dotted === 0) whole = true;
      else markPath(written, dotted === -1 ? path : path.slice(0, dotted));
    }
    const patch: Record<string, unknown> = {};
    const fill = (node: Mark, path: string[]) => {
      if (node.whole) patch[path.join(".")] = this.valueAt(path);
      node.children?.forEach((child, segment) => fill(child, [...path, segment]));
    };
    fill(written, []);
    return { patch, whole };
  }

  /**
   * Forget the changes: they are written, or replaced by what the store holds
   */
  clear(): void {
    this.marks = {};
    // The code may still hold a value it read before, and change it later
    for (const snapshot of this.snapshots.values()) {
      snapshot.print = fingerprint(this.valueAt(snapshot.path));
    }
  }
}

/**
 * Get the object behind an editable view
 * @param object - an object, or a view given by {@link forUpdate}
 * @returns the object itself
 */
export function rawOf<T>(object: T): T {
  return ((object && typeof object === "object" && raws.get(object)) || object) as T;
}

/**
 * Remember that an object was read from its repository: it is saved through its editable form only
 * @param object - the object
 * @returns the object
 */
export function markLoaded<T>(object: T): T {
  if (object && typeof object === "object") loaded.add(rawOf(object));
  return object;
}

/**
 * Whether an object was read from its repository
 * @param object - the object, or its editable form
 * @returns false for a new object
 */
export function isLoaded(object: object): boolean {
  return loaded.has(rawOf(object));
}

/**
 * Get the editable form of an object: a view of the same object that records what changes through it
 *
 * The same view is given each time. What was assigned to the object before the first call is not recorded.
 * @param object - the object, or its editable form
 * @returns the editable form
 */
export function forUpdate<T extends object>(object: T): T {
  const target = rawOf(object);
  let tracker = trackers.get(target);
  if (!tracker) {
    tracker = new Tracker(target);
    trackers.set(target, tracker);
  }
  return tracker.proxy;
}

/**
 * Whether an object was asked for update
 * @param object - the object, or its editable form
 * @returns true once {@link forUpdate} was called for it
 */
export function isForUpdate(object: object): boolean {
  return trackers.has(rawOf(object));
}

/**
 * Get what changed in an object since it was asked for update, or last saved
 * @param object - the object, or its editable form
 * @returns the changes, undefined for an object that was never asked for update
 */
export function changesOf(object: object): ModelChanges | undefined {
  return trackers.get(rawOf(object))?.changes();
}

/**
 * Record a change that the editable form of an object cannot see, like one made on the object itself
 *
 * Nothing is recorded for an object that was never asked for update.
 * @param object - the object, or its editable form
 * @param paths - the paths that changed, each one as its list of keys
 * @returns a function that forgets these changes, the ones that were already recorded excepted
 */
export function recordChanges(object: object, paths: string[][]): () => void {
  const tracker = trackers.get(rawOf(object));
  const undo = paths.map(path => tracker?.markUntil(path));
  return () => undo.forEach(forget => forget?.());
}

/**
 * Forget the changes of an object: they were written, or replaced by what the store holds
 * @param object - the object, or its editable form
 */
export function clearChanges(object: object): void {
  trackers.get(rawOf(object))?.clear();
}

/**
 * Whether the save in progress of an object writes it whole
 * @param object - the object, or its editable form
 * @returns true during {@link saveWhole}
 */
export function isSavedWhole(object: object): boolean {
  return wholes.has(rawOf(object));
}

/**
 * Save an object that was read from its repository whole, as a new one is: every attribute it holds is written
 *
 * For a replacement of the stored object, like a `PUT`. What another request wrote since the object was read is
 * overwritten: `save()` on the editable form writes only what changed. It calls the `save()` of the object, so what
 * its model adds there still runs.
 * @param object - the object, or its editable form
 * @param object.save - its save method
 */
export async function saveWhole(object: { save(): Promise<unknown> }): Promise<void> {
  const target = rawOf(object);
  wholes.add(target);
  try {
    await object.save();
  } finally {
    wholes.delete(target);
  }
  clearChanges(target);
}
