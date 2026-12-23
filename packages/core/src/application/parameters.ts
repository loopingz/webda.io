import { NotEnumerable } from "@webda/utils";
import { useLog } from "@webda/workout";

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
   * Set the literal defaults {@link load} gives to the parameters that are not defined
   *
   * The application calls it with the `Defaults` of the service in `webda.module.json`: the `@default` of the
   * parameters class that the compiler read as JSON literals.
   * @param defaults - the default of each parameter that has one
   * @returns this for chaining
   */
  setDefaults(defaults?: Record<string, unknown>): this {
    this.defaults = defaults;
    return this;
  }

  /**
   * Load raw parameters by assigning them onto this instance, then set the ones still undefined to their literal
   * default
   *
   * An override therefore sees the configured values only in `params`, and the values with their defaults in
   * `this` once it has called `super.load(params)`: it only has to compute the defaults that are not literals.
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
    return this;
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
