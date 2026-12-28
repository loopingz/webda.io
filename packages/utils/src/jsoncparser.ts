const COMMENTS = Symbol("comments");

/** Options for reading JSONC data or editing it while preserving comments. */
export interface JSONCParseOptions {
  /** Return comment-preserving proxies for editing and saving (default: false). */
  edit?: boolean;
}

/** Base class for all nodes in a JSONC abstract syntax tree, carrying associated comment metadata. */
abstract class JSONCNode {
  /**
   * Wrap a plain JS value into the appropriate JSONCNode subclass.
   *
   * @param arg0 - the value to wrap
   * @returns the corresponding JSONC node
   */
  static fromValue(arg0: any): JSONCObject | JSONCValue | JSONCArray {
    if (arg0 === null || typeof arg0 !== "object") {
      return new JSONCValue(arg0);
    }
    // A value read from a proxy keeps its node, with its comments
    if (arg0["$$target"] instanceof JSONCNode) {
      return arg0["$$target"] as JSONCObject;
    }
    if (arg0 instanceof JSONCArrayProxy) {
      return arg0["array"] as JSONCArray;
    }
    if (Array.isArray(arg0)) {
      return new JSONCArray(arg0);
    }
    return new JSONCObject(arg0);
  }
  /**
   * [comments]
   */
  [COMMENTS]: {
    prefix: string;
    suffix: string;
    endOfLine: string;
    startEndOfLine: string;
  } = {
    prefix: "",
    suffix: "",
    endOfLine: "",
    startEndOfLine: ""
  };

  /**
   * Copy all comment metadata from another node onto this one.
   *
   * @param node - the source node to copy comments from
   */
  cloneComments(node: JSONCNode) {
    (Object.keys(this[COMMENTS]) as (keyof JSONCNode[typeof COMMENTS])[]).forEach(key => {
      this[COMMENTS][key] = node[COMMENTS][key];
    });
  }
}

/**
 * Remove block comments from a string.
 *
 * @param str - the input string
 * @returns the string without block comments
 */
function stripComments(str: string) {
  return str.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Represents a JSONC object `{ ... }` with ordered properties and formatting metadata. */
class JSONCObject extends JSONCNode {
  /**
   * Indentation
   */
  indentation: number = 2;
  /**
   * Whether sorted is enabled
   */
  sorted: boolean = false;
  /**
   * Whether multiline is enabled
   */
  multiline: boolean = true;

  /** Create a new JSONCObject.
   * @param value - optional plain object to initialize from
   */
  constructor(value?: any) {
    super();
    if (value) {
      this.properties = Object.keys(value).map(key => {
        return new JSONCProperty(new JSONCKey(key), JSONCNode.fromValue(value[key]));
      });
    }
  }
  /**
   * Properties
   */
  properties: JSONCProperty[] = [];

  /** Detect indentation, multiline layout, and sort order from existing properties. */
  computeFormatting() {
    // Keep with the default formatting
    if (this.properties.length === 0) {
      return;
    }
    // Check if the properties are sorted
    const sorted = this.properties.map(prop => prop.key.name).sort();
    this.multiline = false;
    let currentCount = -1;
    this.sorted = true;
    for (const ind in this.properties) {
      if (this.properties[ind].key.name !== sorted[ind]) {
        this.sorted = false;
      }
      if (this.properties[ind][COMMENTS].endOfLine.includes("\n")) {
        this.multiline = true;
      }
      const uncommented = stripComments(this.properties[ind].key[COMMENTS].prefix).split("\n").at(-1)?.length ?? 0;
      if (currentCount === -1) {
        currentCount = uncommented;
      } else if (currentCount !== uncommented) {
        // Cannot determine the indentation
        currentCount = -2;
      }
    }
    // By default use current object indentation + 2
    if (currentCount === -2) {
      this.indentation = 2 + stripComments(this[COMMENTS].prefix.split("\n").at(-1) ?? "").length;
    } else {
      this.indentation = currentCount;
    }
  }

  /**
   * Add a property to this object, maintaining sort order and `$schema`-first placement.
   *
   * @param property - the property to add
   */
  addProperty(property: JSONCProperty) {
    property.key[COMMENTS].prefix = " ".repeat(this.indentation);
    if (this.multiline) {
      property[COMMENTS].endOfLine = "\n";
    }
    // Schema should always be the first property
    if (property.key.name === "$schema") {
      this.properties.unshift(property);
    } else {
      this.properties.push(property);
    }
    if (this.sorted) {
      this.properties.sort((a, b) => a.key.name.localeCompare(b.key.name));
    }
  }

  /**
   * Serialize this object to a JSONC string, preserving comments and whitespace.
   *
   * @param separator - trailing separator (e.g. comma)
   * @returns the formatted JSONC string
   */
  toString(separator: string = "") {
    let res = this[COMMENTS].prefix + "{" + this[COMMENTS].startEndOfLine;
    for (let i = 0; i < this.properties.length; i++) {
      res += this.properties[i].toString(i < this.properties.length - 1 ? "," : "");
    }
    res += this[COMMENTS].suffix + "}" + separator + this[COMMENTS].endOfLine;
    return res;
  }

  /**
   * Return a Proxy that behaves like a plain object but writes back to this JSONC tree.
   *
   * @returns a proxy object
   */
  toProxy(): Record<string | symbol, any> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    return new Proxy(
      {},
      {
        get: (target, prop) => {
          if (prop == "toString") {
            // eslint-disable-next-line
            return function () {
              return self.toString();
            };
          }
          if (prop == "toJSON") {
            // eslint-disable-next-line
            return function () {
              return self.toJSON();
            };
          }
          if (prop === "$$target") {
            return self;
          }
          const property = self.properties.find(p => p.key.name === prop);
          return property ? property.value.toProxy() : undefined;
        },
        set: (target, prop, value) => {
          const property = self.properties.find(p => p.key.name === prop);
          const newValue = JSONCNode.fromValue(value);
          if (property) {
            newValue.cloneComments(property.value);
            property.value = newValue;
          } else {
            self.addProperty(new JSONCProperty(new JSONCKey(prop as string), newValue));
          }
          return true;
        },
        deleteProperty: (target, prop) => {
          const index = self.properties.findIndex(p => p.key.name === prop);
          if (index !== -1) {
            self.properties.splice(index, 1);
          }
          return true;
        },
        // Enumerate the JSONC tree so Object.keys/entries, for...in and `in` see writes.
        ownKeys: () => self.properties.map(p => p.key.name),
        has: (target, prop) => self.properties.some(p => p.key.name === prop),
        getOwnPropertyDescriptor: (target, prop) => {
          const property = self.properties.find(p => p.key.name === prop);
          if (!property) {
            return undefined;
          }
          return { value: property.value.toProxy(), writable: true, enumerable: true, configurable: true };
        }
      }
    );
  }

  /**
   * Convert to a plain JavaScript object (strips comments).
   *
   * @returns the plain object
   */
  toJSON(): Record<string, any> {
    const obj: any = {};
    this.properties.forEach(prop => {
      obj[prop.key.name] = prop.value.toJSON();
    });
    return obj;
  }
}

/** Represents a JSONC leaf value (string, number, boolean, or null). */
class JSONCValue extends JSONCNode {
  /**
   * Value
   */
  value: any;
  /**
   * [comments]
   */
  [COMMENTS] = {
    prefix: " ",
    suffix: "",
    endOfLine: "",
    startEndOfLine: ""
  };

  /** Create a new JSONCValue.
   * @param value - the raw scalar value
   */
  constructor(value: any) {
    super();
    this.value = value;
  }

  /**
   * Serialize the value with its surrounding comments and whitespace.
   *
   * @param sep - trailing separator
   * @returns the formatted string
   */
  toString(sep: string = "") {
    return this[COMMENTS].prefix + JSON.stringify(this.value) + this[COMMENTS].suffix + sep + this[COMMENTS].endOfLine;
  }

  /**
   * Return the raw value (no proxy needed for scalars).
   *
   * @returns the raw value
   */
  toProxy(): any {
    return this.value;
  }

  /**
   * Return the raw value.
   *
   * @returns the raw value
   */
  toJSON(): any {
    return this.value;
  }
}

/** Represents a key-value pair inside a JSONCObject. */
class JSONCProperty extends JSONCNode {
  /**
   * Key
   */
  key: JSONCKey;
  /**
   * Value
   */
  value: JSONCValue | JSONCObject | JSONCArray;

  /** Create a new JSONCProperty.
   * @param key - the property key node
   * @param value - the property value node
   */
  constructor(key: JSONCKey, value: JSONCValue | JSONCObject | JSONCArray) {
    super();
    this.key = key;
    this.value = value;
  }

  /**
   * Serialize this property as `"key": value` with comments preserved.
   *
   * @param separator - trailing separator (e.g. comma)
   * @returns the formatted string
   */
  toString(separator: string = "") {
    return (
      this[COMMENTS].prefix +
      this.key.toString() +
      ":" +
      this.value.toString() +
      this[COMMENTS].suffix +
      separator +
      this[COMMENTS].endOfLine
    );
  }
}

/** Represents a quoted property key inside a JSONC object. */
class JSONCKey extends JSONCNode {
  /**
   * Name
   */
  name: string;

  /** Create a new JSONCKey.
   * @param name - the property name
   */
  constructor(name: string) {
    super();
    this.name = name;
  }

  /**
   * Serialize the key as a double-quoted string with surrounding whitespace/comments.
   *
   * @returns the formatted key string
   */
  toString() {
    return this[COMMENTS].prefix + JSON.stringify(this.name) + this[COMMENTS].suffix;
  }
}

/** Array subclass that mirrors mutations to the underlying JSONCArray AST node. */
class JSONCArrayProxy extends Array {
  /**
   * Return plain Array for derived methods like `map` and `filter`.
   *
   * @returns the Array constructor
   */
  static get [Symbol.species]() {
    return Array;
  }

  /** Create a new JSONCArrayProxy.
   * @param array - the underlying JSONCArray AST node
   */
  constructor(private array: JSONCArray) {
    super();
    array.elements.forEach(el => {
      super.push(el.toProxy());
    });
  }

  /**
   * Serialize the array with its original comments and formatting.
   * @returns the formatted JSONC string
   */
  toString(): string {
    return this.array.toString();
  }

  /**
   * Append items to both the proxy array and the underlying AST.
   *
   * @param items - items to append
   * @returns the new array length
   */
  push(...items: any[]): number {
    this.array.elements.push(...this.mapper(items));
    return super.push(...items);
  }

  /**
   * Remove the last element from both the proxy array and the underlying AST.
   *
   * @returns the removed element
   */
  pop(): any | undefined {
    this.array.elements.pop();
    return super.pop();
  }

  /**
   * Remove the first element from both the proxy array and the underlying AST.
   *
   * @returns the removed element
   */
  shift() {
    this.array.elements.shift();
    return super.shift();
  }

  /**
   * Convert plain values to JSONC nodes with appropriate formatting for this array.
   *
   * @param items - the values to convert
   * @returns the formatted JSONC nodes
   */
  mapper(items: any[]) {
    return items.map(item => this.array.computePrefix(JSONCNode.fromValue(item)));
  }

  /**
   * Prepend items to both the proxy array and the underlying AST.
   *
   * @param items - items to prepend
   * @returns the new array length
   */
  unshift(...items: any[]): number {
    this.array.elements.unshift(...this.mapper(items));
    return super.unshift(...items);
  }

  /**
   * Splice elements in both the proxy array and the underlying AST.
   *
   * @param start - start index
   * @param deleteCount - number of elements to remove
   * @param rest - elements to insert
   * @returns the removed elements
   */
  splice(start: unknown, deleteCount?: unknown, ...rest: unknown[]): any[] {
    this.array.elements.splice(start as number, deleteCount as number, ...this.mapper(rest));
    return super.splice(start as number, deleteCount as number, ...rest);
  }
}

/** Represents a JSONC array `[ ... ]` with elements and formatting metadata. */
class JSONCArray extends JSONCNode {
  /**
   * Whether multiline is enabled
   */
  multiline: boolean = true;
  /**
   * Indentation
   */
  indentation: number = 2;

  /** Create a new JSONCArray.
   * @param value - optional array of values to initialize from
   */
  constructor(value?: any[]) {
    super();
    this.elements =
      value?.map((el: any) => {
        return JSONCNode.fromValue(el);
      }) || [];
  }

  /**
   * Elements
   */
  elements: (JSONCValue | JSONCObject | JSONCArray)[];

  /** Detect indentation and multiline layout from existing elements. */
  computeFormatting() {
    // Keep with the default formatting
    if (this.elements.length === 0) {
      this.indentation = stripComments(this[COMMENTS].prefix.split("\n").at(-1) ?? "").length + 2;
      return;
    }
    // Check if the properties are sorted
    this.multiline = false;
    let currentCount = -1;
    for (const ind in this.elements) {
      if (this.elements[ind][COMMENTS].endOfLine.includes("\n")) {
        this.multiline = true;
      }
      const uncommented = stripComments(this.elements[ind][COMMENTS].prefix).split("\n").at(-1)?.length ?? 0;
      if (currentCount === -1) {
        currentCount = uncommented;
      } else if (currentCount !== uncommented) {
        // Cannot determine the indentation
        currentCount = -2;
      }
    }
    // By default use current object indentation + 2
    if (currentCount === -2) {
      this.indentation = 2 + stripComments(this[COMMENTS].prefix.split("\n").at(-1) ?? "").length;
    } else {
      this.indentation = currentCount;
    }
  }

  /**
   * Apply this array's indentation and newline style to a new element node.
   *
   * @param property - the node to format
   * @returns the formatted node
   */
  computePrefix(property: JSONCObject | JSONCValue | JSONCArray) {
    if (this.multiline) {
      property[COMMENTS].prefix = " ".repeat(this.indentation);
    } else {
      property[COMMENTS].prefix = " ";
    }
    property[COMMENTS].endOfLine = this.multiline ? "\n" : "";
    return property;
  }

  /**
   * Serialize this array to a JSONC string, preserving comments and whitespace.
   *
   * @returns the formatted JSONC string
   */
  toString() {
    let res = this[COMMENTS].prefix + "[";
    for (let i = 0; i < this.elements.length; i++) {
      res += this.elements[i].toString(i < this.elements.length - 1 ? "," : "");
    }
    res += this[COMMENTS].suffix + "]" + this[COMMENTS].endOfLine;
    return res;
  }

  /**
   * Return a JSONCArrayProxy that mirrors mutations back to this AST node.
   *
   * @returns the proxy array
   */
  toProxy(): JSONCArrayProxy {
    return new JSONCArrayProxy(this);
  }

  /**
   * Convert to a plain JavaScript array (strips comments).
   *
   * @returns the plain array
   */
  toJSON(): any[] {
    return this.elements.map(el => el.toJSON());
  }
}

/**
 * Parse a JSONC string into an AST of JSONCNode objects.
 *
 * @param jsoncString - the JSONC source string
 * @returns the root node of the parsed tree
 */
function parseJsoncToTree(jsoncString: string): JSONCValue | JSONCObject | JSONCArray {
  let i = 0;
  return parseValue();

  /**
   * Parse the next JSON value (object, array, string, keyword, or number) at position `i`.
   *
   * @returns the parsed JSONC node
   */
  function parseValue(): JSONCValue | JSONCObject | JSONCArray {
    const first = i == 0;
    const prefix = skipWhitespace();
    const char = jsoncString[i];
    let value: JSONCValue | JSONCObject | JSONCArray;

    if (char === "{") {
      value = parseObject();
    } else if (char === "[") {
      value = parseArray();
    } else if (char === '"') {
      value = parseString();
    } else if (char === "t" || char === "f" || char === "n") {
      value = parseKeyword();
    } else if (char === "-" || (char >= "0" && char <= "9")) {
      value = parseNumber();
    } else {
      // Handle invalid characters or unexpected end of input
      throw new Error(`Unexpected character at position ${i} : '${jsoncString[i]}'`);
    }
    value[COMMENTS].prefix = prefix;
    if (first) {
      value[COMMENTS].endOfLine += jsoncString.substring(i);
    }
    return value;
  }

  /**
   * Parse a JSONC object `{ ... }` starting after the opening brace.
   *
   * @returns the parsed object node
   */
  function parseObject(): JSONCObject {
    const obj = new JSONCObject();
    i++; // Consume '{'
    let whitespace = skipWhitespace();
    if (whitespace.includes("\n")) {
      const lines = whitespace.split("\n");
      obj[COMMENTS].startEndOfLine = lines.shift() + "\n";
      whitespace = lines.join("\n");
    }

    while (i < jsoncString.length && jsoncString[i] !== "}") {
      const key = parseKey();
      key[COMMENTS].prefix = whitespace;
      whitespace = skipWhitespace();
      if (jsoncString[i] !== ":") {
        throw new Error(`Expected ':' at position ${i}`);
      }
      key[COMMENTS].suffix = whitespace;
      i++; // Consume ':'
      whitespace = skipWhitespace();
      const value = parseValue();
      const prop = new JSONCProperty(key, value);
      value[COMMENTS].prefix = whitespace;
      obj.properties.push(prop);

      prop[COMMENTS].suffix = skipWhitespace();
      if (jsoncString[i] === ",") {
        i++; // Consume ','
        whitespace = skipWhitespace();
        const newLine = whitespace.indexOf("\n");
        if (newLine !== -1) {
          prop[COMMENTS].endOfLine = whitespace.substring(0, newLine + 1);
          whitespace = whitespace.substring(newLine + 1);
        }
      } else if (prop[COMMENTS].suffix.includes("\n")) {
        const lines = prop[COMMENTS].suffix.split("\n");
        prop[COMMENTS].endOfLine = lines.shift() + "\n";
        prop[COMMENTS].suffix = "";
        obj[COMMENTS].suffix = lines.join("\n");
      }
    }

    if (i >= jsoncString.length || jsoncString[i] !== "}") {
      throw new Error(`Expected '}' at position ${i}`);
    }
    i++; // Consume '}'
    obj.computeFormatting();
    return obj;
  }

  /**
   * Parse a JSONC array `[ ... ]` starting after the opening bracket.
   *
   * @returns the parsed array node
   */
  function parseArray(): JSONCArray {
    const arr = new JSONCArray();
    i++; // Consume '['
    let whitespace = skipWhitespace();

    while (i < jsoncString.length && jsoncString[i] !== "]") {
      const value = parseValue();
      value[COMMENTS].prefix = whitespace;
      arr.elements.push(value);

      whitespace = skipWhitespace();
      value[COMMENTS].suffix = whitespace;
      if (jsoncString[i] === ",") {
        i++; // Consume ','
        whitespace = skipWhitespace();
        const newLine = whitespace.indexOf("\n");
        if (newLine !== -1) {
          value[COMMENTS].endOfLine += whitespace.substring(0, newLine + 1);
          whitespace = whitespace.substring(newLine + 1);
        }
      } else if (value[COMMENTS].suffix.includes("\n")) {
        const lines = value[COMMENTS].suffix.split("\n");
        value[COMMENTS].endOfLine = lines.shift() + "\n";
        value[COMMENTS].suffix = "";
        arr[COMMENTS].suffix = lines.join("\n");
      }
    }

    if (i >= jsoncString.length || jsoncString[i] !== "]") {
      throw new Error(`Expected ']' at position ${i}`);
    }
    i++; // Consume ']'
    arr.computeFormatting();
    return arr;
  }

  /**
   * Parse a double-quoted string literal and return it as a JSONCValue.
   *
   * @returns the parsed string value
   */
  function parseString(): JSONCValue {
    const start = i;
    i++; // Consume '"'
    while (i < jsoncString.length && jsoncString[i] !== '"') {
      // An escaped character never ends the string
      i += jsoncString[i] === "\\" ? 2 : 1;
    }
    if (i >= jsoncString.length) {
      throw new Error(`Expected '"' at position ${jsoncString.length}`);
    }
    i++; // Consume '"'
    return new JSONCValue(parseLiteral(start));
  }

  /**
   * Read the string literal that ends at the current position
   *
   * @param start - position of its opening quote
   * @returns the string, its escapes replaced
   */
  function parseLiteral(start: number): string {
    try {
      return JSON.parse(jsoncString.substring(start, i));
    } catch {
      // The message of JSON.parse quotes the text, which can be a secret
      throw new Error(`Invalid string at position ${start}`);
    }
  }

  /**
   * Parse a property key (quoted string) and return it as a JSONCKey.
   *
   * @returns the parsed key
   */
  function parseKey(): JSONCKey {
    const key = parseString();
    return new JSONCKey(key.value);
  }

  /**
   * Parse a keyword literal (`true`, `false`, or `null`).
   *
   * @returns the parsed keyword value
   */
  function parseKeyword(): JSONCValue {
    if (jsoncString.substring(i, i + 4) === "true") {
      i += 4;
      return new JSONCValue(true);
    } else if (jsoncString.substring(i, i + 5) === "false") {
      i += 5;
      return new JSONCValue(false);
    } else if (jsoncString.substring(i, i + 4) === "null") {
      i += 4;
      return new JSONCValue(null);
    } else {
      throw new Error(`Unexpected keyword at position ${i}`);
    }
  }

  /**
   * Parse a numeric literal: optional minus, integer part, optional fraction and exponent (JSON number grammar).
   *
   * @returns the parsed number value
   */
  function parseNumber(): JSONCValue {
    const start = i;
    const skipDigits = () => {
      const from = i;
      while (i < jsoncString.length && jsoncString[i] >= "0" && jsoncString[i] <= "9") {
        i++;
      }
      return i > from;
    };
    if (jsoncString[i] === "-") {
      i++;
    }
    let valid = skipDigits();
    if (valid && jsoncString[i] === ".") {
      i++;
      valid = skipDigits();
    }
    if (valid && (jsoncString[i] === "e" || jsoncString[i] === "E")) {
      i++;
      if (jsoncString[i] === "+" || jsoncString[i] === "-") {
        i++;
      }
      valid = skipDigits();
    }
    if (!valid) {
      throw new Error(`Invalid number at position ${start}`);
    }
    return new JSONCValue(Number(jsoncString.substring(start, i)));
  }

  /**
   * Advance past whitespace and comments, returning the skipped text.
   *
   * @returns the skipped whitespace and comment text
   */
  function skipWhitespace(): string {
    const start = i;
    let inStarComment = false;
    let inSlashComment = false;
    while (i < jsoncString.length) {
      // Skip we are in /* */ comments
      if (inStarComment) {
        if (jsoncString[i] === "*" && jsoncString[i + 1] === "/") {
          i += 2;
          inStarComment = false;
          continue;
        }
        i++;
        continue;
      }
      // Skip as we are in a // comment
      if (inSlashComment) {
        if (jsoncString[i] === "\n") {
          inSlashComment = false;
        }
        i++;
        continue;
      }
      // Start of a comment /*
      if (i < jsoncString.length - 2 && jsoncString[i] === "/" && jsoncString[i + 1] === "*") {
        i += 2;
        inStarComment = true;
        continue;
      }
      // Start of a comment //
      if (i < jsoncString.length - 2 && jsoncString[i] === "/" && jsoncString[i + 1] === "/") {
        i += 2;
        inSlashComment = true;
        continue;
      }
      // Skip whitespace
      if (!/\s/.test(jsoncString[i])) {
        break;
      }
      i++;
    }
    return jsoncString.substring(start, i);
  }
}

/**
 * JSON with Comments (JSONC) parser and serializer.
 *
 * Returns plain data by default. Edit mode preserves comments and whitespace when
 * serialized back with `stringify`.
 */
export class JSONCParser {
  /**
   * Parse a JSONC string into plain data, or a comment-preserving proxy in edit mode.
   *
   * In edit mode, the returned object behaves like a JavaScript object/array but retains
   * comment and whitespace metadata so that a subsequent `stringify` call reproduces
   * the original formatting.
   *
   * @param jsoncString - The JSONC source string to parse.
   * @param options - Set `edit: true` to retain comments and formatting for saving.
   * @returns The parsed value.
   */
  static parse(jsoncString: string, options: JSONCParseOptions = {}) {
    if (options.edit) {
      return parseJsoncToTree(jsoncString).toProxy();
    }
    try {
      // Most callers supply ordinary JSON; avoid building a comment tree for it.
      return JSON.parse(jsoncString);
    } catch {
      return parseJsoncToTree(jsoncString).toJSON();
    }
  }

  /**
   * Serialize a value to a string.
   *
   * If `tree` is a comment-aware proxy produced by `parse`, its original formatting
   * (including comments and whitespace) is preserved. Otherwise falls back to
   * `JSON.stringify`.
   *
   * @param tree - The value to serialize.
   * @param replacer - Optional replacer passed to `JSON.stringify` for non-proxy values.
   * @param space - Indentation for `JSON.stringify` fallback.
   * @returns The serialized string.
   */
  static stringify(tree: any, replacer?: (key: string, value: any) => any, space?: string | number): string {
    return tree instanceof JSONCNode || tree?.["$$target"] instanceof JSONCNode || tree instanceof JSONCArrayProxy
      ? tree.toString()
      : JSON.stringify(tree, replacer, space);
  }
}
