import { Binary, type BinaryService, CoreModel, MemoryBinaryFile, useCore, WebdaError } from "@webda/core";
import type { Repository } from "@webda/models";
import { bind, parse, type Query, type QueryParameters } from "@webda/ql";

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
 * Refuse a write of a part of the data: it is in the binary, which is only replaced as a whole
 * @param attributes - the attributes written
 */
function refuseData(attributes: string[]): void {
  const refused = attributes.find(attribute => attribute.split(".")[0] === "data");
  if (refused !== undefined) {
    throw new WebdaError.BadRequest(`Cannot write '${refused}': the data of a BinaryModel is replaced as a whole`);
  }
}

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
    // A data not uploaded yet is part of the JSON, so that a write through the repository of a parent class keeps it in
    // the object. Not a method: the schemas of the children would no longer be the ones of their attributes
    const { toJSON } = this;
    Object.defineProperty(this, "toJSON", {
      value: () => (this.needsUpload() ? { ...toJSON.call(this), data: this.__data } : toJSON.call(this)),
      enumerable: false,
      configurable: true,
      writable: true
    });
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
   * Persist the model, with its data
   * @returns this instance for chaining
   */
  async save() {
    await this.uploadData();
    return super.save();
  }

  /**
   * Patch the object, with its data when it is part of the patch
   * @param values - the attributes to change
   * @returns this instance for chaining
   */
  async patch(values: any): Promise<this> {
    if (!("data" in values)) {
      return super.patch(values);
    }
    const { data, ...others } = values;
    this.data = data;
    return super.patch({ ...others, ...(await this.uploadData()) });
  }

  /**
   * Upload the data if it was modified, and store its binary on the object
   */
  async updateBinary() {
    if (this.needsUpload()) {
      await this.getRepository().patch(this.getPrimaryKey(), (await this.uploadData()) as any);
    }
  }

  /**
   * Upload the data if it was modified, without storing the object
   * @returns the attributes to store, already set on this instance
   */
  protected async uploadData(): Promise<Record<string, unknown>> {
    const changes: Record<string, unknown> = {};
    if (!this.needsUpload()) {
      return changes;
    }
    const content = JSON.stringify(this.__data);
    if (content === undefined) {
      throw new WebdaError.BadRequest("The data of a BinaryModel must be a JSON value");
    }
    // The binary service patches its target once the content is stored: the caller writes these changes with the
    // rest of the object, that may not exist yet
    const target = Object.create(this, {
      patch: { value: async (values: Record<string, unknown>) => Object.assign(changes, values) }
    });
    this.__dataUpdated = false;
    try {
      const service = useCore().getBinaryStore(this as any, "__binary") as BinaryService;
      await service.store(
        target,
        "__binary",
        new MemoryBinaryFile(gzipSync(Buffer.from(content)), { name: `data.json.gz` })
      );
    } catch (err) {
      this.__dataUpdated = true;
      throw err;
    }
    this.load(changes as any);
    return changes;
  }

  /**
   * Upload the data in every write of the repository of this model
   *
   * The data is uploaded first, then the object is stored with its binary: a failed upload stores nothing. The
   * operations on a part of an object (`incrementAttributes`, `updateMany`...) are refused on the data.
   * @param repository - the repository of the store
   * @returns the repository to use
   */
  static wrapRepository(repository: Repository<any>): Repository<any> {
    /**
     * Upload the data of what is written
     * @param key - the object written
     * @param values - an instance, or some attributes
     * @returns what to store, its data uploaded
     */
    const upload = async (key: any, values: any): Promise<any> => {
      if (values instanceof BinaryModel) {
        await values.uploadData();
        return values;
      }
      refuseData(Object.keys(values).filter(attribute => attribute !== "data"));
      if (!("data" in values)) {
        return values;
      }
      const { data, ...others } = values;
      // The binary is attached to the stored class, that can be a child of this one
      const stored = (await repository.get(key)) as BinaryModel;
      stored.data = data;
      return { ...others, ...(await stored.uploadData()) };
    };
    const writes: Partial<Repository<any>> = {
      create: async (values: any, save?: boolean) => {
        if (save === false) {
          return repository.create(values, save);
        }
        // An instance of another class is copied without its data
        if (values instanceof BinaryModel) {
          await values.uploadData();
        }
        const item: BinaryModel = (repository as any).buildItem(values);
        await item.uploadData();
        return repository.create(item, save);
      },
      update: async (values: any, ...condition: any[]) =>
        repository.update(await upload(repository.getPrimaryKey(values), values), ...condition),
      patch: async (key: any, values: any, ...condition: any[]) => {
        const changes = await upload(key, values);
        if (changes.__binary?.hash) {
          const stored = (await repository.get(key)) as BinaryModel;
          // The data is still in the object itself (written by a previous version): a patch would leave it there, and
          // it is what is read first
          if (stored.needsUpload()) {
            stored.load(changes);
            stored.__dataUpdated = false;
            return repository.update(stored, ...condition);
          }
        }
        return repository.patch(key, changes, ...condition);
      },
      updateMany: async (statement: string | Query, params?: QueryParameters) => {
        const query = typeof statement === "string" ? parse(params ? bind(statement, params) : statement) : statement;
        refuseData((query.assignments ?? []).map(({ field }) => field));
        return repository.updateMany(statement, params);
      },
      incrementAttributes: async (key: any, info: any, ...condition: any[]) => {
        refuseData(Array.isArray(info) ? info.map(i => i.property ?? i) : Object.keys(info));
        return repository.incrementAttributes(key, info, ...condition);
      },
      upsertItemToCollection: async (key: any, attribute: any, ...item: [any, ...any[]]) => {
        refuseData([attribute]);
        return repository.upsertItemToCollection(key, attribute, ...item);
      },
      deleteItemFromCollection: async (key: any, attribute: any, ...item: [any, ...any[]]) => {
        refuseData([attribute]);
        return repository.deleteItemFromCollection(key, attribute, ...item);
      },
      removeAttribute: async (key: any, attribute: any, ...condition: any[]) => {
        refuseData([attribute]);
        return repository.removeAttribute(key, attribute, ...condition);
      }
    };
    return Object.assign(Object.create(repository), writes);
  }
}
