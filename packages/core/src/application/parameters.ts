import { NotEnumerable } from "@webda/utils";
import { useLog } from "@webda/workout";
import type { JSONSchema7 } from "json-schema";

/**
 * JSON Schema keyword holding a templated or computed default expression on a parameter property
 */
export const DEFAULT_TEMPLATE_KEYWORD = "x-webda-default";

/**
 * A templated default extracted from a parameter's JSON Schema property
 */
export interface ParameterDefaultTemplate {
  /**
   * Template or arithmetic expression referencing sibling parameters (e.g. `2*${keepAlive}`, `./${url}`)
   */
  template: string;
  /**
   * JSON Schema `type` of the target parameter, used to coerce the resolved value (`integer`, `number`, etc.)
   */
  type?: string | string[];
}

/** Valid dotted identifier path inside `${...}` */
const PLACEHOLDER_PATH = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

/** Prototype-chain keys rejected in template paths */
const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Check whether `key` is an own property or a subclass getter (never on `Object.prototype`)
 * @param target - the object to inspect
 * @param key - property name
 * @returns true when `key` is safely readable from `target`
 */
function hasSafeProperty(target: object, key: string): boolean {
  if (Object.hasOwn(target, key)) return true;
  let proto = Object.getPrototypeOf(target);
  while (proto && proto !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (desc) return typeof desc.get === "function";
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

/**
 * Extract a finite numeric value from a plain number or a numeric value object (such as `FileSize` or `Duration`)
 * @param value - the candidate operand
 * @returns a finite number, or undefined
 */
function numericValueOf(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    !(value instanceof Date) &&
    typeof value.valueOf === "function" &&
    value.valueOf !== Object.prototype.valueOf
  ) {
    const primitive = value.valueOf();
    if (typeof primitive === "number" && Number.isFinite(primitive)) {
      return primitive;
    }
  }
  return undefined;
}

/**
 * Read a dotted property path from `source` without traversing `Object.prototype`
 * @param source - the parameters object
 * @param path - the dotted path
 * @returns `{ found, value }`
 */
function readParameterPath(source: Record<string, unknown>, path: string): { found: boolean; value?: unknown } {
  if (!PLACEHOLDER_PATH.test(path)) {
    return { found: false };
  }
  let current: unknown = source;
  for (const key of path.split(".")) {
    if (FORBIDDEN_PATH_KEYS.has(key)) {
      return { found: false };
    }
    if (current == null || typeof current !== "object" || !hasSafeProperty(current, key)) {
      return { found: false };
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current === undefined ? { found: false } : { found: true, value: current };
}

/**
 * Safely evaluate an arithmetic expression containing numbers and `${path}` placeholders
 *
 * Supports `+`, `-`, `*`, `/`, `%`, unary `+`/`-`, and parentheses without `eval` or `new Function`.
 * Returns `undefined` when any referenced parameter is missing or not a finite number, when syntax is invalid,
 * or when the result is non-finite (e.g. division by zero).
 * @param expr - the arithmetic expression
 * @param source - the parameters object providing variable values
 * @returns the numeric result, or undefined
 */
function evaluateArithmetic(expr: string, source: Record<string, unknown>): number | undefined {
  let pos = 0;
  let placeholders = 0;
  const skipWs = () => {
    while (pos < expr.length && /\s/.test(expr[pos])) pos++;
  };
  const parseExpr = (): number | undefined => {
    let left = parseTerm();
    if (left === undefined) return undefined;
    while (true) {
      skipWs();
      const op = expr[pos];
      if (op === "+" || op === "-") {
        pos++;
        const right = parseTerm();
        if (right === undefined) return undefined;
        left = op === "+" ? left + right : left - right;
      } else {
        return left;
      }
    }
  };
  const parseTerm = (): number | undefined => {
    let left = parseUnary();
    if (left === undefined) return undefined;
    while (true) {
      skipWs();
      const op = expr[pos];
      if (op === "*" || op === "/" || op === "%") {
        pos++;
        const right = parseUnary();
        if (right === undefined) return undefined;
        if (op === "*") left = left * right;
        else if (op === "/") left = left / right;
        else left = left % right;
      } else {
        return left;
      }
    }
  };
  const parseUnary = (): number | undefined => {
    skipWs();
    const ch = expr[pos];
    if (ch === "+" || ch === "-") {
      pos++;
      const operand = parseUnary();
      if (operand === undefined) return undefined;
      return ch === "-" ? -operand : operand;
    }
    return parsePrimary();
  };
  const parsePrimary = (): number | undefined => {
    skipWs();
    if (pos >= expr.length) return undefined;
    if (expr[pos] === "(") {
      pos++;
      const inner = parseExpr();
      if (inner === undefined) return undefined;
      skipWs();
      if (expr[pos] !== ")") return undefined;
      pos++;
      return inner;
    }
    if (expr.startsWith("${", pos)) {
      const end = expr.indexOf("}", pos + 2);
      if (end === -1) return undefined;
      const lookup = readParameterPath(source, expr.slice(pos + 2, end));
      const numeric = lookup.found ? numericValueOf(lookup.value) : undefined;
      if (numeric === undefined) {
        return undefined;
      }
      placeholders++;
      pos = end + 1;
      return numeric;
    }
    const numMatch = /^(?:\d+(?:\.\d+)?|\.\d+)/.exec(expr.slice(pos));
    if (numMatch) {
      pos += numMatch[0].length;
      return Number(numMatch[0]);
    }
    return undefined;
  };
  const result = parseExpr();
  if (result === undefined || placeholders === 0) return undefined;
  skipWs();
  if (pos !== expr.length || !Number.isFinite(result)) return undefined;
  return result;
}

/**
 * Coerce a resolved single-placeholder value to the schema target type(s)
 * @param value - the referenced parameter value
 * @param types - the allowed JSON Schema types (empty when unconstrained)
 * @returns the coerced value, or undefined if incompatible
 */
function coerceSingleValue(value: unknown, types: string[]): unknown {
  if (types.length === 0) {
    return typeof value === "object" && value !== null ? structuredClone(value) : value;
  }
  if (types.includes("integer") && !types.includes("number")) {
    if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
    if (typeof value === "string" && value.trim() !== "") {
      const n = Number(value);
      if (Number.isFinite(n)) return Math.trunc(n);
    }
  }
  if (types.includes("number")) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const n = Number(value);
      if (Number.isFinite(n)) return n;
    }
  }
  if (types.includes("boolean") && typeof value === "boolean") {
    return value;
  }
  if (types.includes("array") && Array.isArray(value)) {
    return structuredClone(value);
  }
  if (types.includes("object") && typeof value === "object" && value !== null && !Array.isArray(value)) {
    return structuredClone(value);
  }
  if (types.includes("string")) {
    return String(value);
  }
  return undefined;
}

/**
 * Interpolate `${path}` placeholders in a string template
 *
 * Returns `undefined` when any referenced variable is missing or malformed so unresolved external templates
 * (such as deployer placeholders `${package.version}`) are never turned into `"undefined"`.
 * @param template - the template string
 * @param source - the parameters object
 * @returns the interpolated string, or undefined
 */
function interpolateString(template: string, source: Record<string, unknown>): string | undefined {
  let result = "";
  let cursor = 0;
  let index: number;
  while ((index = template.indexOf("${", cursor)) !== -1) {
    const end = template.indexOf("}", index + 2);
    if (end === -1) return undefined;
    const lookup = readParameterPath(source, template.slice(index + 2, end));
    if (!lookup.found) return undefined;
    result += template.slice(cursor, index) + String(lookup.value);
    cursor = end + 1;
  }
  return result + template.slice(cursor);
}

/**
 * Resolve a templated default (`x-webda-default`) against sibling parameters and coerce to the target schema type
 * @param template - the template or arithmetic expression (e.g. `2*${keepAlive}`, `./${url}`)
 * @param type - the JSON Schema `type` of the property
 * @param source - the parameters object holding already-loaded and literal-defaulted sibling values
 * @returns the resolved value, or undefined when any dependency is missing or invalid
 */
export function resolveTemplatedDefault(
  template: string,
  type: string | string[] | undefined,
  source: Record<string, unknown>
): unknown {
  const types = type === undefined ? [] : Array.isArray(type) ? type : [type];
  const numericOnly = types.length > 0 && types.every(t => t === "number" || t === "integer");
  const integerOnly = types.includes("integer") && !types.includes("number");

  const bare = /^\s*\$\{([^}]+)\}\s*$/.exec(template);
  if (bare) {
    const lookup = readParameterPath(source, bare[1]);
    if (!lookup.found) return undefined;
    return coerceSingleValue(lookup.value, types);
  }

  if (numericOnly) {
    const result = evaluateArithmetic(template, source);
    if (result === undefined) return undefined;
    return integerOnly ? Math.trunc(result) : result;
  }

  if (types.includes("number") || types.includes("integer")) {
    const result = evaluateArithmetic(template, source);
    if (result !== undefined) {
      return integerOnly ? Math.trunc(result) : result;
    }
  }

  if (types.length === 0 || types.includes("string")) {
    return interpolateString(template, source);
  }

  return undefined;
}

/**
 * Extract literal defaults (`default`) and templated defaults (`x-webda-default`) from a service parameter schema
 * @param schema - the JSON Schema of the parameters class
 * @returns the extracted defaults and templates (each undefined when empty)
 */
export function extractSchemaDefaults(schema?: JSONSchema7): {
  defaults?: Record<string, unknown>;
  templates?: Record<string, ParameterDefaultTemplate>;
} {
  if (!schema?.properties) {
    return {};
  }
  let defaults: Record<string, unknown> | undefined;
  let templates: Record<string, ParameterDefaultTemplate> | undefined;
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (!prop || typeof prop !== "object") continue;
    if (prop.default !== undefined) {
      defaults ??= {};
      defaults[name] = prop.default;
    } else {
      const tpl = (prop as Record<string, unknown>)[DEFAULT_TEMPLATE_KEYWORD];
      if (typeof tpl === "string") {
        templates ??= {};
        templates[name] = { template: tpl, type: prop.type };
      }
    }
  }
  return { defaults, templates };
}

/**
 * Typed configuration parameters shared by services, models and behaviors
 */
export class Parameters {
  /**
   * Watch for changes on the parameters and call watchers when a parameter is changed
   */
  @NotEnumerable
  private watchers: {
    props: string[];
    callback: (params: any) => void;
  }[] = [];

  /**
   * Literal defaults of the parameters, see {@link setDefaults}
   */
  @NotEnumerable
  private defaults?: Record<string, unknown>;

  /**
   * Templated defaults of the parameters (`x-webda-default`), see {@link setDefaults}
   */
  @NotEnumerable
  private defaultTemplates?: Record<string, ParameterDefaultTemplate>;

  /**
   * Backing storage for generated parameter accessors (e.g. `@WebdaAutoSetter` value types such as `FileSize` and `Duration`)
   */
  @NotEnumerable
  protected __storage: Record<string, any> = {};

  /**
   * Serialize enumerable parameters along with any values held in generated accessor storage
   * @returns plain object representation
   */
  toJSON(): any {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(this)) {
      result[key] = (this as any)[key];
    }
    return Object.assign(result, this.__storage);
  }

  /**
   * Set the literal and templated defaults {@link load} gives to parameters left undefined
   *
   * The application populates these from `Schema.properties.*.default` and `Schema.properties.*["x-webda-default"]`
   * in `webda.module.json`.
   * @param defaults - literal defaults for each parameter that has one
   * @param templates - templated/computed default expressions for parameters referencing sibling values
   * @returns this for chaining
   */
  setDefaults(defaults?: Record<string, unknown>, templates?: Record<string, ParameterDefaultTemplate>): this {
    this.defaults = defaults;
    this.defaultTemplates = templates;
    return this;
  }

  /**
   * Extract and set literal and templated defaults from a JSON Schema
   * @param schema - the parameters JSON Schema
   * @returns this for chaining
   */
  setSchemaDefaults(schema?: JSONSchema7): this {
    const { defaults, templates } = extractSchemaDefaults(schema);
    return this.setDefaults(defaults, templates);
  }

  /**
   * Load raw parameters by assigning them onto this instance, then set the ones still undefined to their literal
   * default, and finally resolve templated defaults (`x-webda-default`) in dependency order
   *
   * An override therefore sees the configured values only in `params`, and the values with their defaults in
   * `this` once it has called `super.load(params)`: it only has to compute defaults that depend on external state.
   * Defaults are copied, so changing an object or an array default does not change it for another instance.
   * @param params - the service parameters
   * @returns this for chaining
   */
  load(params: any = {}): this {
    Object.assign(this, params);
    for (const name in this.defaults) {
      if ((this as any)[name] === undefined) {
        const value = this.defaults[name];
        (this as any)[name] = typeof value === "object" && value !== null ? structuredClone(value) : value;
      }
    }
    if (this.defaultTemplates) {
      const pending = Object.keys(this.defaultTemplates).filter(name => (this as any)[name] === undefined);
      let progress = pending.length > 0;
      while (progress && pending.length > 0) {
        progress = false;
        for (let i = 0; i < pending.length;) {
          const name = pending[i];
          const entry = this.defaultTemplates[name];
          const resolved = resolveTemplatedDefault(entry.template, entry.type, this as Record<string, unknown>);
          if (resolved !== undefined) {
            (this as any)[name] = resolved;
            pending.splice(i, 1);
            progress = true;
          } else {
            i++;
          }
        }
      }
    }
    return this;
  }

  /**
   * Remove values, so that the next {@link load} gives these parameters their default
   * @param names - the parameters
   */
  unset(names: string[]): void {
    for (const name of names) {
      delete (this as any)[name];
      delete this.__storage[name];
    }
  }

  /**
   * Remember the current values
   * @returns a function that puts them back
   */
  snapshot(): () => void {
    const values = { ...this };
    const storage = { ...this.__storage };
    return () => {
      this.unset([...Object.keys(this), ...Object.keys(this.__storage)]);
      Object.assign(this, values);
      Object.assign(this.__storage, storage);
    };
  }

  /**
   * Update parameters and call watchers if a parameter was changed
   * @param params - the service parameters
   * @param delta - the delta
   * @returns this for chaining
   */
  update(params: any = {}, delta: any): this {
    this.load(params);
    // Check delta to call watchers
    for (const watcher of this.watchers) {
      if (watcher.props.some(p => p in delta)) {
        const watchers = [];
        const proxy = new Proxy(this, {
          get: (target, prop) => {
            if (!watchers.includes(prop)) {
              watchers.push(prop);
            }
            return target[prop as keyof this];
          }
        });
        // We need to call the watcher with another proxy
        watcher.callback(proxy);
        // Update the watcher props if they accessed new properties
        if (watchers.length) {
          watcher.props = Array.from(new Set([...watcher.props, ...watchers]));
        }
      }
    }
    return this;
  }

  /**
   * Watch for changes on the parameters and call watchers when a parameter is changed
   * @param callback - the callback function
   * @returns this for chaining
   */
  with(callback: (params: this) => void): this {
    const watchers = [];
    const proxy = new Proxy(this, {
      get: (target, prop) => {
        if (!watchers.includes(prop)) {
          watchers.push(prop);
        }
        return target[prop as keyof this];
      }
    });
    callback(proxy);
    // If properties were accessed, add the watcher
    if (watchers.length) {
      this.watchers.push({ props: watchers, callback });
    } else {
      useLog("WARN", "Parameters.with: No properties accessed in callback");
    }
    return this;
  }
}
