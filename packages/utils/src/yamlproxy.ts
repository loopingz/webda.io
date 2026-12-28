import * as yaml from "yaml";

/**
 * The document or the collection behind each wrapper
 */
const nodesMap = new WeakMap<any, any>();

/**
 * Property of an alias node holding the node it named when the document was loaded
 *
 * It is a property and not a map, so the clone of an alias keeps it.
 */
const ALIAS_TARGET = Symbol("webda.alias");

/**
 * Keys never copied from a document
 */
const IGNORED_KEYS = ["__proto__", "constructor", "prototype"];

/**
 * Number of nodes the aliases of a document can add to it once resolved
 */
const MAX_ALIASED_NODES = 100_000;

/**
 * Utility class that load and serialize YAML data
 *
 * It return proxy objects that can be manipulated as regular objects
 * But that are linked to the original YAML data, so we can serialize them back
 * keeping the original comments and structure
 */
export class YAMLProxy {
  /**
   * Parse a YAML string into a comment-aware proxy object.
   *
   * Single-document strings return a single proxy; multi-document strings return an array of proxies.
   *
   * The aliases (`*name`) and the merge keys (`<<`) are resolved. Two aliases of one anchor give the same object, so a
   * change made through one is seen through the other, and the document keeps its anchors and aliases when it is
   * written back. A key set on a map that gets it from a merge is written in that map only.
   *
   * @param data - The YAML source string to parse.
   * @returns A proxy object (or array of proxies for multi-document YAML) retaining comment/whitespace metadata.
   * @throws If the document is not valid, or has an alias or a merge key that cannot be resolved
   */
  static parse(data: string): any {
    const docs = yaml.parseAllDocuments(data);
    if (docs.length === 1) {
      return new YAMLDocument(docs[0]).getProxy();
    }
    return docs.map(d => new YAMLDocument(d).getProxy());
  }

  /**
   * Get the values of a document where they are written, before its aliases and merge keys are resolved
   *
   * @param data - what {@link YAMLProxy.parse} returned
   * @returns the written values, undefined if data is not a YAML document
   */
  static getWritten(data: any): YAMLWritten | undefined {
    const documents = Array.isArray(data) ? data : [data];
    if (!documents.length || !documents.every(doc => doc?.["$$target"] instanceof YAMLDocument)) {
      return undefined;
    }
    return new YAMLWritten(documents.map(doc => nodeOf(doc).contents));
  }

  /**
   * Serialize a value back to a YAML string.
   *
   * If `obj` is a `YAMLProxy` instance, its original formatting and comments are preserved.
   * Arrays are joined with `\n---\n` (multi-document). Plain objects/values fall back to `yaml.stringify`.
   *
   * @param obj - The value to serialize.
   * @returns The YAML string representation.
   */
  static stringify(obj: any): string {
    // A parsed document proxy keeps its comments and formatting
    const target = obj?.["$$target"];
    if (target instanceof YAMLDocument) {
      return target.toYAML();
    }
    if (obj instanceof YAMLProxy) {
      return obj.toString();
    } else if (Array.isArray(obj)) {
      return obj.map(o => YAMLProxy.stringify(o)).join("\n---\n");
    }
    return yaml.stringify(obj);
  }
}

/**
 * A value as it is written in a YAML document, once whatever the number of aliases that read it
 */
export class YAMLWrittenValue {
  /**
   * Create the access to a value
   * @param node - the yaml.js Scalar node
   * @param path - where the value is written
   * @param isKey - whether it is also the name of a key: a new value would rename it
   */
  constructor(
    protected node: yaml.Scalar<any>,
    readonly path: string[],
    readonly isKey: boolean
  ) {}

  /**
   * Get the value
   * @returns the value
   */
  get value(): any {
    return this.node.value;
  }

  /**
   * Set the value in the document, the objects already read from it are not updated
   */
  set value(value: any) {
    this.node.value = value;
    // The style of the previous text may not fit
    delete this.node.type;
    delete this.node.source;
  }
}

/**
 * The values of a YAML document where they are written
 */
export class YAMLWritten {
  /**
   * Every value, in the order of the document
   */
  readonly values: YAMLWrittenValue[];
  /**
   * Values by node
   */
  protected nodes = new Map<any, YAMLWrittenValue>();

  /**
   * Read the values
   * @param contents - the root node of each document
   */
  constructor(protected contents: any[]) {
    const names = new Set<any>();
    const found: [any, string[]][] = [];
    /**
     * Collect the scalars below a node, an alias has none
     * @param node - the node
     * @param path - its path
     */
    const collect = (node: any, path: string[]) => {
      if (yaml.isMap(node)) {
        for (const pair of node.items as yaml.Pair<any, any>[]) {
          names.add(dereference(pair.key));
          collect(pair.value, [...path, keyOf(pair)]);
        }
      } else if (yaml.isSeq(node)) {
        node.items.forEach((item, index) => collect(item, [...path, String(index)]));
      } else if (yaml.isScalar(node)) {
        found.push([node, path]);
      }
    };
    contents.forEach((node, index) => collect(node, contents.length > 1 ? [String(index)] : []));
    this.values = found.map(([node, path]) => {
      const value = new YAMLWrittenValue(node, path, names.has(node));
      this.nodes.set(node, value);
      return value;
    });
    // The text of a key can have an anchor, its path would show this text
    names.forEach(node => {
      if (!this.nodes.has(node)) this.nodes.set(node, new YAMLWrittenValue(node, [], true));
    });
  }

  /**
   * Get the values that a path can read: the one it reads, and the ones of the merge keys it overrides
   *
   * @param path - the path, once the aliases and the merge keys are resolved
   * @returns the values
   */
  at(path: (string | number)[]): YAMLWrittenValue[] {
    let nodes = this.contents.length > 1 ? [] : this.contents;
    for (const segment of path) {
      nodes = [...new Set(nodes.flatMap(node => candidates(node, String(segment))))];
    }
    return nodes.map(node => this.nodes.get(node)).filter(value => value !== undefined);
  }

  /**
   * Get the whole document with every key, including the ones hidden by another map
   *
   * Where {@link YAMLWritten.at} has several values, it holds the first one.
   *
   * @returns the plain value
   */
  toFull(): any {
    /**
     * Join nodes found at the same path
     * @param nodes - the nodes
     * @returns the plain value
     */
    const join = (nodes: any[]): any => {
      const maps = nodes.filter(node => yaml.isMap(node));
      if (maps.length) {
        const keys = new Set(maps.flatMap(keysOf).filter(key => !IGNORED_KEYS.includes(key)));
        return Object.fromEntries(
          [...keys].map(key => [key, join([...new Set(maps.flatMap(map => candidates(map, key)))])])
        );
      }
      const lists = nodes.filter(node => yaml.isSeq(node));
      if (lists.length) {
        const length = Math.max(...lists.map(list => list.items.length));
        return Array.from({ length }, (_, index) => join(lists.flatMap(list => candidates(list, String(index)))));
      }
      return nodes[0]?.value ?? null;
    };
    return this.contents.length > 1 ? {} : join(this.contents);
  }
}

/**
 * Get the names of the keys of a map, with the ones it merges
 *
 * @param map - the yaml.js Map node
 * @returns the names
 */
function keysOf(map: yaml.YAMLMap<any, any>): string[] {
  return map.items.flatMap(pair => (isMerge(pair) ? mergeSources(pair).flatMap(keysOf) : [keyOf(pair)]));
}

/**
 * Get the nodes that give a child of a node: its own one, then the ones of its merge keys, even when they are hidden
 *
 * @param node - the yaml.js node
 * @param name - key, or index in a list
 * @returns the nodes, aliases resolved
 */
function candidates(node: any, name: string): any[] {
  if (yaml.isSeq(node)) {
    const item = node.items[Number(name)];
    return item === undefined ? [] : [dereference(item)];
  }
  if (!yaml.isMap(node)) {
    return [];
  }
  const pairs = node.items as yaml.Pair<any, any>[];
  return [
    ...pairs.filter(pair => !isMerge(pair) && keyOf(pair) === name).map(pair => dereference(pair.value)),
    ...pairs
      .filter(isMerge)
      .flatMap(mergeSources)
      .flatMap(source => candidates(source, name))
  ];
}

/**
 * YAML proxies interface
 */
interface YAMLProxies {
  /**
   * Get the proxy
   */
  getProxy(): any;
  /**
   * Clone operation
   */
  clone(): any;
}

/**
 * Get the document or the collection behind a wrapper or its proxy
 *
 * @param item - the wrapper or its proxy
 * @returns the yaml.js document or collection node
 */
function nodeOf(item: any): any {
  return nodesMap.get(item["$$target"] ?? item);
}

/**
 * Get the node named by an alias
 *
 * @param node - any yaml.js node
 * @returns the node of the anchor for an alias, the node itself otherwise
 */
function dereference(node: any): any {
  return yaml.isAlias(node) ? (node as any)[ALIAS_TARGET] : node;
}

/**
 * Tell if a pair is a merge key: a `<<` without quotes
 *
 * @param pair - the pair of a map
 * @returns true for a merge key
 */
function isMerge(pair: yaml.Pair<any, any>): boolean {
  return yaml.isScalar(pair.key) && pair.key.value === "<<" && pair.key.type === "PLAIN";
}

/**
 * Get the maps that a merge key adds
 *
 * @param pair - the pair of the merge key
 * @returns the yaml.js Map nodes, the first ones win
 * @throws If a source is not a map
 */
function mergeSources(pair: yaml.Pair<any, any>): yaml.YAMLMap<any, any>[] {
  const value = dereference(pair.value);
  const sources = (yaml.isSeq(value) ? value.items : [value]).map(dereference);
  if (!sources.every(source => yaml.isMap(source))) {
    throw new Error("Invalid YAML: the value of a merge key (<<) must be a map, or a list of maps");
  }
  return sources;
}

/**
 * Get the property name of a pair
 *
 * @param pair - the pair of a map
 * @returns the name
 * @throws If the key is a map or a list
 */
function keyOf(pair: yaml.Pair<any, any>): string {
  const key: yaml.Node = dereference(pair.key);
  if (!yaml.isScalar(key)) {
    throw new Error(
      `Invalid YAML: a map or a list cannot be a key (character ${key.range?.[0]}), quote it if it is text`
    );
  }
  return String(key.value);
}

/**
 * Link each alias of a document to its node
 *
 * @param doc - the yaml.js document
 * @throws If the document has errors, an alias without anchor or inside its own anchor, or if the aliases stand for too
 *   many nodes
 */
function linkAliases(doc: yaml.Document.Parsed) {
  if (doc.errors.length) {
    // The next lines of the message quote the document, which can hold secrets
    throw new Error(`Invalid YAML: ${doc.errors[0].message.split("\n")[0].replace(/:$/, "")}`);
  }
  const anchors = new Map<string, any>();
  const sizes = new Map<any, number>();
  let added = 0;
  /**
   * Count the nodes a node stands for, its aliases resolved
   * @param node - the node or pair
   * @returns the number of nodes
   */
  const sizeOf = (node: any): number => {
    const known = sizes.get(node);
    if (known !== undefined) {
      return known;
    }
    let size = 1;
    if (yaml.isAlias(node)) {
      size = sizeOf(dereference(node));
    } else if (yaml.isPair(node)) {
      size = sizeOf(node.key) + sizeOf(node.value);
    } else if (yaml.isCollection(node)) {
      size = (node.items as any[]).reduce((total, item) => total + sizeOf(item), 1);
    }
    sizes.set(node, size);
    return size;
  };
  yaml.visit(doc, {
    /**
     * Link an alias, or record an anchor
     * @param _key - position in the parent
     * @param node - the node
     * @param path - its ancestors
     */
    Node(_key, node: any, path) {
      if (!yaml.isAlias(node)) {
        if (node.anchor) {
          anchors.set(node.anchor, node);
        }
        return;
      }
      const target = anchors.get(node.source);
      if (!target) {
        throw new Error(`Invalid YAML: the alias *${node.source} has no anchor before it`);
      }
      if (path.includes(target)) {
        throw new Error(`Invalid YAML: the alias *${node.source} is inside its own anchor`);
      }
      (node as any)[ALIAS_TARGET] = target;
      added += sizeOf(target);
      if (added > MAX_ALIASED_NODES) {
        throw new Error(
          `Invalid YAML: excessive alias count, the aliases stand for more than ${MAX_ALIASED_NODES} nodes`
        );
      }
    }
  });
}

/**
 * Copy a node without its anchors, its aliases replaced by what they stand for
 *
 * @param source - the yaml.js node
 * @returns a node that can be placed anywhere, in any document
 */
function detach(source: any): any {
  const node = source.clone();
  delete node.anchor;
  yaml.visit(node, {
    /**
     * Drop the anchor of a node, or replace an alias
     * @param _key - position in the parent
     * @param item - the node
     * @returns the replacement of an alias
     */
    Node(_key, item: any) {
      if (yaml.isAlias(item)) {
        return detach(dereference(item));
      }
      delete item.anchor;
    }
  });
  return node;
}

/**
 * Convert a yaml.js node into a plain value, or into the proxy of a collection.
 *
 * @param node - the yaml.js AST node
 * @param cache - the proxies already created for the document, so every alias of a node gives the same one
 * @returns the plain value or proxy
 */
function getYAMLNode(node: any, cache: Map<any, any>): any {
  const item = dereference(node);
  if (!yaml.isCollection(item)) {
    return item?.value ?? null;
  }
  if (!cache.has(item)) {
    cache.set(item, (yaml.isSeq(item) ? new YAMLArray(item, cache) : new YAMLMap(item, cache)).getProxy());
  }
  return cache.get(item);
}

/**
 * Create the pair of a new property
 *
 * @param name - the name of the property
 * @param node - the node of its value
 * @returns the pair, with quotes for a name that would be a merge key without them
 */
function createPair(name: string, node: any): yaml.Pair<any, any> {
  const key = new yaml.Scalar(name);
  if (name === "<<") {
    key.type = "QUOTE_DOUBLE";
  }
  return new yaml.Pair(key, node);
}

/**
 * Convert a plain JS value (or a wrapper) into a yaml.js AST node for insertion.
 *
 * @param item - the value to convert
 * @returns the yaml.js AST node
 */
function createYAMLNode(item: any): any {
  if (item instanceof YAMLArray || item instanceof YAMLMap) {
    return item.clone();
  }
  if (Array.isArray(item)) {
    const seq = new yaml.YAMLSeq();
    item.forEach(i => seq.items.push(createYAMLNode(i)));
    return seq;
  } else if (item !== null && typeof item === "object") {
    const map = new yaml.YAMLMap();
    Object.entries(item).forEach(([key, value]) => {
      map.items.push(createPair(key, createYAMLNode(value)));
    });
    return map;
  } else {
    return new yaml.Scalar(item);
  }
}

/**
 * Get the value to keep for an inserted node: a wrapper is copied in the document, so its copy must be read and changed
 *
 * @param value - the inserted value
 * @param node - the node created for it
 * @returns the value to keep next to the node
 */
function insertedValue(value: any, node: any): any {
  return value instanceof YAMLArray || value instanceof YAMLMap ? getYAMLNode(node, new Map()) : value;
}

/**
 * Create the node that replaces another one, with the comments of a replaced scalar.
 *
 * @param previous - the replaced node
 * @param value - the new value
 * @returns the yaml.js AST node
 */
function replaceYAMLNode(previous: any, value: any): any {
  const node = createYAMLNode(value);
  if (previous && !yaml.isCollection(previous) && yaml.isScalar(node)) {
    node.comment = previous.comment;
    node.commentBefore = previous.commentBefore;
    node.spaceBefore = previous.spaceBefore;
  }
  return node;
}

/**
 * Populate `target` object properties from a yaml.js Map node's items.
 *
 * @param target - the object to populate
 * @param node - the yaml.js Map node
 * @param cache - the proxies already created for the document
 */
function setYAMLNodes(target: Record<string, any>, node: yaml.YAMLMap<any, any>, cache: Map<any, any>) {
  const pairs: yaml.Pair<any, any>[] = node.items;
  // The keys of the map win over the merged ones, wherever the merge key is
  const own = new Set(pairs.filter(pair => !isMerge(pair)).map(keyOf));
  for (const pair of pairs) {
    if (isMerge(pair)) {
      for (const source of mergeSources(pair)) {
        const merged = getYAMLNode(source, cache);
        for (const key of Object.keys(merged)) {
          if (!own.has(key) && !Object.hasOwn(target, key)) {
            target[key] = merged[key];
          }
        }
      }
      continue;
    }
    const key = keyOf(pair);
    if (!IGNORED_KEYS.includes(key)) {
      target[key] = getYAMLNode(pair.value, cache);
    }
  }
}

/**
 * Get the plain value of a property, for `toJSON`
 *
 * @param value - the value
 * @returns the plain value
 */
function toPlain(value: any): any {
  return typeof value?.toJSON === "function" ? value.toJSON() : value;
}

/**
 * YAML Array Proxy
 */
class YAMLArray<T> extends Array<T> implements YAMLProxies {
  /**
   * Return plain Array for derived methods like `map` and `filter`.
   *
   * @returns the Array constructor
   */
  static get [Symbol.species]() {
    return Array;
  }

  /** Create a new YAMLArrayProxy.
   * @param node - the yaml.js Seq node backing this array
   * @param cache - the proxies already created for the document
   */
  constructor(node: yaml.YAMLSeq, cache: Map<any, any>) {
    super();
    nodesMap.set(this, node);
    node.items.forEach(item => {
      super.push(getYAMLNode(item, cache));
    });
  }

  /**
   * Append items to both this array and the underlying YAML AST.
   *
   * @param items - items to append
   * @returns the new array length
   */
  push(...items: any[]): number {
    this.splice(this.length, 0, ...items);
    return this.length;
  }

  /**
   * Clone the underlying YAML AST node.
   *
   * @returns the cloned node
   */
  clone() {
    return detach(nodeOf(this));
  }

  /**
   * Remove the last element from both this array and the YAML AST.
   *
   * @returns the removed element
   */
  pop(): T | undefined {
    return this.length ? this.splice(this.length - 1, 1)[0] : undefined;
  }

  /**
   * Remove the first element from both this array and the YAML AST.
   *
   * @returns the removed element
   */
  shift(): T | undefined {
    return this.splice(0, 1)[0];
  }

  /**
   * Prepend items to both this array and the underlying YAML AST.
   *
   * @param items - items to prepend
   * @returns the new array length
   */
  unshift(...items: T[]): number {
    this.splice(0, 0, ...items);
    return this.length;
  }

  /**
   * Splice elements in both this array and the underlying YAML AST.
   *
   * @param start - start index
   * @param deleteCount - number of elements to remove
   * @param items - elements to insert
   * @returns the removed elements
   */
  splice(start: number, deleteCount: number = 0, ...items: T[]): T[] {
    const nodes = items.map(createYAMLNode);
    nodeOf(this).items.splice(start, deleteCount, ...nodes);
    // On the array itself: its proxy would write each moved element to the document again
    return Array.prototype.splice.call(
      (this as any)["$$target"],
      start,
      deleteCount,
      ...items.map((item, i) => insertedValue(item, nodes[i]))
    );
  }

  /**
   * Return a Proxy that behaves like an array and writes the assigned elements to the YAML AST.
   *
   * @returns the proxy
   */
  getProxy(): any {
    return new Proxy(this, {
      /**
       * Perform get
       * @param target - the target
       * @param prop - the prop
       * @returns the result
       */
      get(target, prop) {
        return prop === "$$target" ? target : (target as any)[prop];
      },
      /**
       * Perform set
       * @param target - the target
       * @param prop - the prop
       * @param value - the value
       * @returns the result
       */
      set(target, prop, value) {
        const { items } = nodeOf(target);
        if (prop === "length") {
          items.length = Math.min(items.length, value);
        } else if (typeof prop === "string" && /^\d+$/.test(prop) && !Object.is((target as any)[prop], value)) {
          while (items.length < Number(prop)) {
            items.push(new yaml.Scalar(null));
          }
          items[Number(prop)] = replaceYAMLNode(items[Number(prop)], value);
          value = insertedValue(value, items[Number(prop)]);
        }
        (target as any)[prop] = value;
        return true;
      }
    });
  }

  /**
   * Convert to a plain JavaScript array.
   *
   * @returns the plain value
   */
  toJSON(): any[] {
    return Array.from(this, toPlain);
  }
}

/**
 * YAML Map Proxy
 */
class YAMLMap implements YAMLProxies {
  [key: string | symbol]: any;
  /** Create a new YAMLMap.
   * @param node - the yaml.js Map node, or document, to proxy
   * @param cache - the proxies already created for the document
   */
  constructor(node: any, cache: Map<any, any>) {
    nodesMap.set(this, node);
    setYAMLNodes(this, this.getYAMLNodes(), cache);
  }

  /**
   * Get the underlying yaml.js Map node.
   *
   * @returns the yaml.js Map node
   */
  getYAMLNodes() {
    return nodeOf(this);
  }

  /**
   * Clone the underlying YAML AST node.
   *
   * @returns the cloned node
   */
  clone() {
    return detach(this.getYAMLNodes());
  }

  /**
   * Serialize the wrapper
   *
   * @returns its JSON
   */
  toYAML(): string {
    return JSON.stringify(this);
  }

  /**
   * Return a Proxy that behaves like a plain object but writes back to the YAML AST.
   *
   * @returns the proxy object
   */
  getProxy(): any {
    return new Proxy(this, {
      /**
       * Perform get
       * @param target - the target
       * @param prop - the prop
       * @returns the result
       */
      get(target, prop) {
        if (prop === "toString") {
          return () => target.toYAML();
        }
        return prop === "$$target" ? target : target[prop];
      },
      /**
       * Perform set
       * @param target - the target
       * @param prop - the prop
       * @param value - the value
       * @returns the result
       */
      set(target, prop, value) {
        // Writing back what was read keeps the alias or the merge key it comes from
        if (Object.hasOwn(target, prop) && Object.is(target[prop], value)) {
          return true;
        }
        const { items } = target.getYAMLNodes();
        const pair = items.find((attr: yaml.Pair<any, any>) => !isMerge(attr) && keyOf(attr) === prop);
        if (pair) {
          pair.value = replaceYAMLNode(pair.value, value);
          target[prop] = insertedValue(value, pair.value);
        } else {
          const node = createYAMLNode(value);
          items.push(createPair(prop as string, node));
          target[prop] = insertedValue(value, node);
        }
        return true;
      },
      /**
       * Delete property
       * @param target - the target
       * @param prop - the prop
       * @returns the result
       */
      deleteProperty(target, prop) {
        const node = target.getYAMLNodes();
        const own = node.items.filter((attr: yaml.Pair<any, any>) => !isMerge(attr));
        const merged = node.items
          .filter(isMerge)
          .flatMap(mergeSources)
          .some((source: any) => Object.hasOwn(getYAMLNode(source, new Map()), prop));
        node.items = (merged ? own : node.items).filter(
          (attr: yaml.Pair<any, any>) => isMerge(attr) || keyOf(attr) !== prop
        );
        delete target[prop];
        if (merged) {
          // A merge key brings all the keys of its source: write the remaining ones in the map instead
          const written = new Set(own.map(keyOf));
          for (const key of Object.keys(target).filter(name => !written.has(name))) {
            node.items.push(createPair(key, createYAMLNode(target[key])));
          }
        }
        return true;
      }
    });
  }
  /**
   * Convert to a plain JavaScript object.
   *
   * @returns the plain object
   */
  toJSON(): any {
    return Object.fromEntries(Object.keys(this).map(key => [key, toPlain(this[key])]));
  }
}

/**
 * YAML Document Proxy
 */
class YAMLDocument extends YAMLMap {
  /**
   * Create the wrapper of a document
   *
   * @param doc - the yaml.js document
   */
  constructor(doc: yaml.Document.Parsed) {
    linkAliases(doc);
    if (!doc.contents || (yaml.isScalar(doc.contents) && doc.contents.value === null)) {
      // An empty document, where keys can be added
      (doc as yaml.Document).contents = new yaml.YAMLMap();
    } else if (!yaml.isMap(doc.contents)) {
      throw new Error("Invalid YAML: the document must be a map");
    }
    super(doc, new Map());
  }

  /**
   * Get the underlying yaml.js document contents node.
   *
   * @returns the document contents node
   */
  getYAMLNodes() {
    return nodeOf(this).contents;
  }

  /**
   * Serialize the document with its comments, anchors and aliases
   *
   * An alias whose anchor was replaced or removed keeps its value: it is written in full.
   *
   * @returns the YAML text
   */
  toYAML(): string {
    const doc = nodeOf(this);
    const anchors = new Map<string, any>();
    yaml.visit(doc, {
      /**
       * Replace the aliases that no longer name their node
       * @param _key - position in the parent
       * @param node - the node
       * @returns the replacement of an alias
       */
      Node(_key, node: any) {
        if (!yaml.isAlias(node)) {
          if (node.anchor) {
            anchors.set(node.anchor, node);
          }
        } else if (anchors.get(node.source) !== dereference(node)) {
          return detach(dereference(node));
        }
      }
    });
    return doc.toString();
  }
}
