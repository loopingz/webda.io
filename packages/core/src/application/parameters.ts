import { AsyncLocalStorage } from "node:async_hooks";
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

/** The literal and the templated defaults of a schema */
type SchemaDefaults = { defaults?: Record<string, unknown>; templates?: Record<string, ParameterDefaultTemplate> };

/**
 * The defaults of the parameters classes, from the schema of the module that declares them
 *
 * Shared by every copy of this module in the process: a test loads this package both compiled and from its sources.
 */
const schemaDefaults: { classes: WeakMap<object, SchemaDefaults>; names: Map<string, SchemaDefaults | null> } = ((
  globalThis as any
)[Symbol.for("webda.parametersDefaults")] ??= { classes: new WeakMap(), names: new Map() });

/**
 * Give a parameters class the defaults of its schema: an object of this class, or of a subclass that has none of its
 * own, then gets them from `load()` wherever it is created
 * @param parametersClass - the parameters class
 * @param schema - its JSON Schema
 */
export function registerParametersDefaults(parametersClass: object, schema?: JSONSchema7): void {
  const found = extractSchemaDefaults(schema);
  if (found.defaults || found.templates) {
    schemaDefaults.classes.set(parametersClass, found);
  } else {
    schemaDefaults.classes.delete(parametersClass);
  }
}

/**
 * Give the defaults of a schema to every parameters class of this name
 *
 * For tests only: they load a class from its sources while the module declares the compiled one, so the class
 * cannot be the key. A name declared with two different sets of defaults gets none.
 * @param name - the name of the parameters class
 * @param schema - its JSON Schema
 */
export function registerParametersDefaultsByName(name: string, schema?: JSONSchema7): void {
  const found = extractSchemaDefaults(schema);
  const known = schemaDefaults.names.get(name);
  if (known === undefined) {
    schemaDefaults.names.set(name, found);
  } else if (JSON.stringify(known) !== JSON.stringify(found)) {
    schemaDefaults.names.set(name, null);
  }
}

/**
 * Typed configuration parameters shared by services, models and behaviors
 */
export class Parameters {
  /**
   * The callbacks given to {@link with}, each with the parameters that it read
   */
  @NotEnumerable
  private watchers: ParameterWatcher[] = [];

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
    if (!this.defaults && !this.defaultTemplates) {
      for (let type = this.constructor; type && type !== Function.prototype; type = Object.getPrototypeOf(type)) {
        const found = schemaDefaults.classes.get(type) ?? schemaDefaults.names.get(type.name);
        if (found) {
          this.defaults = found.defaults;
          this.defaultTemplates = found.templates;
          break;
        }
      }
    }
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
   * Load new values, then run again the {@link with} callbacks that read a parameter of the delta
   * @param params - the service parameters
   * @param delta - an object with a key for each parameter that changed
   * @returns this, once the asynchronous callbacks are done when there are some
   */
  update(params: any = {}, delta: any): this | Promise<this> {
    this.load(params);
    const changed = Object.keys(delta ?? {});
    Parameters.notify(this, changed, false);
    const pending = Parameters.notify(this, changed, true);
    return pending ? pending.then(() => this) : this;
  }

  /**
   * Run a callback now, and again each time one of the parameters that it read changes
   *
   * The parameters are the ones that the callback reads on its argument: after an `await`, a parameter read on the
   * service is not seen. A function that the callback returns, or resolves to, is called before the next run: it
   * releases what this run created, a connection for example. A callback that returns a promise is run again once the
   * whole change is accepted; the other ones run while it is applied, and the change is refused when one throws.
   * @param callback - computes what derives from the parameters
   * @param optional - do not warn when the callback reads no parameter: it is then never run again
   * @returns this, as a promise when the callback returned one
   */
  with(callback: (params: this) => Promise<void | ParameterTeardown>, optional?: boolean): Promise<this>;
  with(callback: (params: this) => void | ParameterTeardown, optional?: boolean): this;
  with(callback: (params: this) => unknown, optional: boolean = false): this | Promise<this> {
    const watcher: ParameterWatcher = { props: [], callback };
    const remove = () => {
      this.watchers = this.watchers.filter(other => other !== watcher);
    };
    const check = () => {
      if (watcher.props.length) return this;
      remove();
      if (!optional) useLog("WARN", "Parameters.with: No properties accessed in callback");
      return this;
    };
    const result = Parameters.run(this, watcher);
    // Registered before an asynchronous callback is done: a change that comes meanwhile runs it again
    this.watchers.push(watcher);
    if (!result) return check();
    return result.then(check, err => {
      // Its owner did not start: it registers the callback again when it tries again
      remove();
      throw err;
    });
  }

  /**
   * Run a callback and record the parameters that it reads
   * @param parameters - the parameters
   * @param watcher - the callback
   * @returns a promise when the callback returned one
   */
  private static run(parameters: Parameters, watcher: ParameterWatcher): void | Promise<void> {
    const read = new Set<string>();
    const proxy = new Proxy(parameters, {
      get: (target, prop, receiver) => {
        if (typeof prop === "string" && !prop.startsWith("__") && !isMethod(target, prop)) read.add(prop);
        // A getter of a subclass reads the parameters that it derives from on this object
        return readParameter(target, prop, receiver);
      },
      // A copy of the parameters uses each of them, and the ones that a change adds
      ownKeys: target => {
        read.add(ANY_PARAMETER);
        return Reflect.ownKeys(target);
      }
    });
    const done = (teardown: unknown) => {
      watcher.teardown = typeof teardown === "function" ? (teardown as ParameterTeardown) : undefined;
      watcher.props = [...new Set([...watcher.props, ...read])];
    };
    let result: unknown;
    try {
      // What the callback reads on the service, and not on its argument, counts too: also after an await
      result = running.callbacks.run({ target: parameters, read }, () => watcher.callback(proxy));
    } finally {
      watcher.props = [...new Set([...watcher.props, ...read])];
    }
    if (result instanceof Promise) {
      watcher.asynchronous = true;
      return Parameters.track(watcher, result.then(done));
    }
    done(result);
  }

  /**
   * Remember the run of a callback until it is done: the next one waits for it
   * @param watcher - the callback
   * @param run - its run
   * @returns the run
   */
  private static track(watcher: ParameterWatcher, run: Promise<void>): Promise<void> {
    watcher.running = run;
    const clear = () => {
      if (watcher.running === run) watcher.running = undefined;
    };
    run.then(clear, clear);
    return run;
  }

  /**
   * Run again the {@link with} callbacks that read one of these parameters, each one after what it returned to undo its
   * former run
   *
   * This method and the next ones are static: a method of the object could have the name of a parameter.
   * @param parameters - the parameters, tracked or not
   * @param changed - the names of the parameters that changed
   * @param asynchronous - the callbacks that returned a promise, or the other ones
   * @returns a promise when asynchronous callbacks ran: it rejects with the first error, once all of them are done
   */
  static notify(parameters: unknown, changed: string[], asynchronous: boolean): Promise<void> | undefined {
    const target = getTarget(parameters);
    if (!target) return undefined;
    const pending: Promise<void>[] = [];
    // A callback can add another one: it already ran with these values
    for (const watcher of [...target.watchers]) {
      if (asynchronous && watcher.handed) {
        // Started while the change was applied: it is not run again, only awaited
        watcher.handed = false;
        pending.push(watcher.running ?? Promise.resolve());
        continue;
      }
      // Started while a change was applied, and the change was given back before it was awaited: it runs again, with
      // the values that are back
      const givenBack = !asynchronous && watcher.handed === true;
      watcher.handed = false;
      if (
        (!!watcher.asynchronous !== asynchronous && !givenBack) ||
        !watcher.props.some(prop => prop === ANY_PARAMETER || changed.includes(prop))
      )
        continue;
      const teardown = watcher.teardown;
      watcher.teardown = undefined;
      if (asynchronous || givenBack) {
        // One run at a time: the former one gives what the next one releases
        const former = watcher.running?.catch(() => {});
        const run = Parameters.track(
          watcher,
          (async () => {
            await former;
            await (teardown ?? watcher.teardown)?.();
            watcher.teardown = undefined;
            await Parameters.run(target, watcher);
          })()
        );
        if (asynchronous) {
          pending.push(run);
        } else {
          run.catch(err => useLog("ERROR", "Parameters.with: a callback cannot use the former parameters", err));
        }
        continue;
      }
      const released = teardown?.();
      if (released instanceof Promise) {
        watcher.asynchronous = true;
        watcher.handed = true;
        Parameters.track(
          watcher,
          released.then(() => Parameters.run(target, watcher))
        ).catch(() => {});
      } else if (Parameters.run(target, watcher)) {
        watcher.handed = true;
      }
    }
    if (!pending.length) return undefined;
    return Promise.allSettled(pending).then(results => {
      const failed = results.find(result => result.status === "rejected") as PromiseRejectedResult | undefined;
      if (failed) throw failed.reason;
    });
  }

  /**
   * Get parameters with their reads recorded: {@link getStartReads} then tells what was read before {@link started}
   * without a {@link with} callback to follow its changes
   * @param parameters - the parameters
   * @returns the parameters, to read and write as the object given; itself when it is not a Parameters
   */
  static tracked<T>(parameters: T): T {
    const target = getTarget(parameters);
    if (!target) return parameters;
    const tracking = getTracking(target);
    return new Proxy(target as T & Parameters, {
      get: (target, prop, receiver) => {
        // A getter of a subclass reads the parameters that it derives from on this object
        const value = readParameter(target, prop, receiver);
        if (typeof prop === "string" && prop !== "type" && !prop.startsWith("__") && !isMethod(target, prop)) {
          const callback = running.callbacks.getStore();
          if (callback?.target === target) {
            callback.read.add(prop);
          } else if (running.captured || (!tracking.running && !running.untracked)) {
            tracking.startReads.add(prop);
          }
        }
        return value;
      }
    });
  }

  /**
   * Whether an object is parameters, of this copy of the module or of another one that the application loads
   * @param parameters - the object
   * @returns true for parameters, tracked or not
   */
  static is(parameters: unknown): parameters is Parameters {
    return getTarget(parameters) !== undefined;
  }

  /**
   * Run a function whose reads are not the ones of a start: a check that runs again at each change, for example
   * @param callback - the function
   * @returns what it returns
   */
  static untracked<T>(callback: () => T): T {
    running.untracked++;
    try {
      return callback();
    } finally {
      running.untracked--;
    }
  }

  /**
   * Run a function that keeps what it reads for the life of the application, whenever it runs: the routes that the
   * router creates once every service has started, for example. Its reads are the ones of a start.
   * @param callback - the function
   * @returns what it returns
   */
  static captured<T>(callback: () => T): T {
    running.captured++;
    try {
      return callback();
    } finally {
      running.captured--;
    }
  }

  /**
   * Declare that the owner of the parameters has started: what it reads from now on is read when it is needed
   * @param parameters - the parameters, tracked or not
   */
  static started(parameters: unknown): void {
    const target = getTarget(parameters);
    if (target) getTracking(target).running = true;
  }

  /**
   * Count the {@link with} callbacks, to {@link forget} the next ones
   * @param parameters - the parameters, tracked or not
   * @returns their number
   */
  static watching(parameters: unknown): number {
    return getTarget(parameters)?.watchers.length ?? 0;
  }

  /**
   * Forget the {@link with} callbacks added after a count, and release what they created: the `init()` that added
   * them failed, and adds them again when it is called again
   * @param parameters - the parameters, tracked or not
   * @param count - the number of callbacks to keep
   */
  static async forget(parameters: unknown, count: number): Promise<void> {
    for (const watcher of getTarget(parameters)?.watchers.splice(count) ?? []) {
      const teardown = watcher.teardown;
      watcher.teardown = undefined;
      try {
        await teardown?.();
      } catch (err) {
        useLog("WARN", "Parameters.forget: a callback could not release what it created", err);
      }
    }
  }

  /**
   * Names of the parameters read before {@link started} that no {@link with} callback read: their owner may still use
   * the value that they had then
   * @param parameters - the parameters, tracked or not
   * @returns the names
   */
  static getStartReads(parameters: unknown): string[] {
    const target = getTarget(parameters);
    if (!target) return [];
    return [...getTracking(target).startReads];
  }
}

/** What is recorded about the reads of parameters */
interface ParameterTracking {
  /** The parameters themselves */
  target: Parameters;
  /** Parameters read through {@link Parameters.tracked} before {@link Parameters.started}, outside a callback */
  startReads: Set<string>;
  /** Whether their owner has started: reads are not recorded anymore */
  running: boolean;
}

/**
 * Key of the tracking of a parameters object, and of what is shared by every copy of this module that an application
 * loads: a package and its tests can each have their own
 */
const TRACKING = Symbol.for("webda.parameters.tracking");

/** What a callback that lists the parameters has read: it runs again for any of them */
const ANY_PARAMETER = "*";

/** Key that the parameters of every copy of this module have */
const BRAND = Symbol.for("webda.parameters");

/** Functions that are running, for every copy of this module */
const running: {
  /** Number of {@link Parameters.untracked} functions */
  untracked: number;
  /** Number of {@link Parameters.captured} functions */
  captured: number;
  /** The {@link Parameters.with} callback that the code runs in, with what it read so far */
  callbacks: AsyncLocalStorage<{ target: Parameters; read: Set<string> }>;
} = ((globalThis as any)[TRACKING] ??= { untracked: 0, captured: 0, callbacks: new AsyncLocalStorage() });

/**
 * Get what is recorded about parameters
 * @param parameters - the parameters themselves
 * @returns their tracking, created when needed
 */
function getTracking(parameters: Parameters): ParameterTracking {
  if (!Object.hasOwn(parameters, TRACKING)) {
    Object.defineProperty(parameters, TRACKING, {
      value: { target: parameters, startReads: new Set(), running: false },
      enumerable: false
    });
  }
  return (parameters as any)[TRACKING];
}

/**
 * Get the parameters themselves
 * @param parameters - parameters, tracked or not, or the plain object of a service without a Parameters class
 * @returns the parameters, undefined for another object
 */
function getTarget(parameters: any): Parameters | undefined {
  if (typeof parameters !== "object" || parameters === null || !parameters[BRAND]) return undefined;
  // Read through a tracked object, it is the tracking of the parameters behind it
  return parameters[TRACKING]?.target ?? parameters;
}

Object.defineProperty(Parameters.prototype, BRAND, { value: true, enumerable: false });

/**
 * Called before the next run of a {@link Parameters.with} callback, to release what the former run created
 */
export type ParameterTeardown = () => void | Promise<void>;

/**
 * A callback given to {@link Parameters.with}
 */
interface ParameterWatcher {
  /** The parameters that it read */
  props: string[];
  /** The callback */
  callback: (params: any) => unknown;
  /** Whether it returned a promise */
  asynchronous?: boolean;
  /** What its last run returned to be undone */
  teardown?: ParameterTeardown;
  /** Its run, while it is not done */
  running?: Promise<void>;
  /** Whether it started while a change was applied, and has to be awaited once the change is accepted */
  handed?: boolean;
}

/**
 * Read a parameter for a proxy
 *
 * A method of {@link Parameters}, overridden or not, runs on the parameters themselves: what `load()` reads is not
 * read by their owner. A method that a subclass adds runs on the proxy, and its reads count.
 * @param target - the parameters
 * @param prop - the name
 * @param receiver - the object that a getter reads on
 * @returns the value
 */
function readParameter(target: any, prop: string | symbol, receiver: any = target): any {
  const value = Reflect.get(target, prop, receiver);
  return isMethod(target, prop) && prop in Parameters.prototype ? value.bind(target) : value;
}

/**
 * Whether a name is a method of the parameters, and not one of them
 * @param target - the parameters
 * @param prop - the name
 * @returns true for a function that a class defines
 */
function isMethod(target: any, prop: string | symbol): boolean {
  if (Object.hasOwn(target, prop)) return false;
  for (let proto = Object.getPrototypeOf(target); proto; proto = Object.getPrototypeOf(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, prop);
    if (descriptor) return typeof descriptor.value === "function";
  }
  return false;
}
