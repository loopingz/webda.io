import { Binary, CoreModel, MemoryBinaryFile } from "@webda/core";

import { gunzipSync, gzipSync } from "zlib";

/**
 * Keep a property out of the stored object and of the JSON of the model
 * @param _target - undefined for a field
 * @param context - decorator context
 */
function NotEnumerable(_target: undefined, context: ClassFieldDecoratorContext) {
  context.addInitializer(function hideProperty(this: any) {
    Object.defineProperty(this, context.name, { enumerable: false, configurable: true, writable: true });
  });
}

/**
 * Object wrapped by the data proxy
 */
type ProxyTarget = Record<string | symbol, unknown>;

/**
 * Binary Model is a model that store its data in a binary file
 */
export class BinaryModel<T = any> extends CoreModel {
  /**
   * Data
   * @serverOnly
   */
  @NotEnumerable
  __data: T;

  /**
   * Binary
   * @serverOnly
   */
  __binary: Binary;

  /**
   * Whether data updated is enabled
   * @serverOnly
   */
  @NotEnumerable
  __dataUpdated: boolean = false;

  /**
   * Create a model, with its binary ready to receive the data
   * @param data - initial data
   */
  constructor(data?: any) {
    super(data);
    this.load(data ?? {});
  }

  /**
   * Proxied accessor that marks the model as dirty on any mutation
   * @returns a Proxy wrapping the underlying data that tracks writes
   */
  public get data(): T {
    const subProxier = (prop: string | symbol): ProxyHandler<ProxyTarget> => {
      return {
        set: (target: ProxyTarget, p: string | symbol, value: unknown) => {
          this.__dataUpdated = true;
          target[p] = value;
          return true;
        },
        get: (target: ProxyTarget, p: string | symbol) => {
          if (Array.isArray(target[p]) || target[p] instanceof Object) {
            return new Proxy(target[p] as ProxyTarget, subProxier(prop));
          }
          return target[p];
        },
        deleteProperty: (t: ProxyTarget, property: string | symbol) => {
          delete t[property];
          this.__dataUpdated = true;
          return true;
        }
      };
    };
    const proxier: ProxyHandler<ProxyTarget> = {
      deleteProperty: (t: ProxyTarget, property: string | symbol) => {
        delete t[property];
        this.__dataUpdated = true;
        return true;
      },
      set: (target: ProxyTarget, p: string | symbol, value: unknown) => {
        this.__dataUpdated = true;
        target[p] = value;
        return true;
      },
      get: (target: ProxyTarget, p: string | symbol) => {
        if (Array.isArray(target[p]) || target[p] instanceof Object) {
          return new Proxy(target[p] as ProxyTarget, subProxier(p));
        }
        return target[p];
      }
    };
    return new Proxy(this.__data as ProxyTarget, proxier) as T;
  }

  /**
   * Replace the underlying data and mark it for upload
   */
  public set data(data: T) {
    this.__data = data;
    this.__dataUpdated = true;
  }

  /**
   * Check whether the in-memory data has been modified and needs to be persisted
   * @returns true if data was mutated since last upload
   */
  needsUpload(): boolean {
    return this.__dataUpdated;
  }

  /**
   * Load and decompress the JSON data from the binary attachment
   * @param force - reload even if data is already in memory
   */
  async loadData(force: boolean = false) {
    if (this.__data && !force) {
      return;
    }
    this.__data = JSON.parse(gunzipSync(await this.__binary.getAsBuffer()).toString());
  }

  /**
   * Persist the model and upload the binary data if it was modified
   * @returns this instance for chaining
   */
  async save() {
    await super.save();
    await this.updateBinary();
    return this;
  }

  /**
   * Update binary
   */
  async updateBinary() {
    if (!this.__dataUpdated) {
      return;
    }
    await this.__binary.upload(
      new MemoryBinaryFile(gzipSync(Buffer.from(JSON.stringify(this.__data))), {
        name: `data.json.gz`
      })
    );
    this.__dataUpdated = false;
  }
}
