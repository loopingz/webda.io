import { assignAll, type Settable, UuidModel } from "@webda/models";

/**
 * Specific type for registry
 */
export class RegistryEntry extends UuidModel {
  /**
   * Storage namespace: an application record holding the key of one of these does not prevent its creation
   */
  static StorageNamespace = "RegistryEntry";
  /** Create a new RegistryEntry
   * @param data - initial data
   */
  constructor(data?: Settable<RegistryEntry>) {
    super(data);
    assignAll(this, data);
  }

  /**
   * Registry entries are not serializable to DTO
   * @returns the result
   */
  toDTO(): undefined {
    return undefined;
  }

  /**
   * No-op DTO deserialization for registry entries
   * @returns this for chaining
   */
  fromDTO(): this {
    return this;
  }

  /**
   * Remove an attribute from the registry
   * @param uuid - the unique identifier
   * @param attribute - the attribute name
   * @returns the result
   */
  static async removeAttribute(uuid: string, attribute: string) {
    // @ts-ignore
    return await RegistryEntry.ref(uuid).removeAttribute(<any>attribute);
  }

  /**
   * Set an attribute from the registry
   * @param uuid - the unique identifier
   * @param attribute - the attribute name
   * @param value - the value to set
   * @returns the result
   */
  static async setAttribute(uuid: string, attribute: string, value: any) {
    // @ts-ignore
    return await RegistryEntry.ref(uuid).setAttribute(<any>attribute, value);
  }

  /**
   * Read an entry, or write it first when data is given
   * @param uuid - the unique identifier
   * @param data - the data to write before the entry is read
   * @returns the entry: as it was read without data (`forUpdate()` gives its editable form), editable with data
   */
  static async get<K = any>(uuid: string, data?: K): Promise<RegistryEntry & K> {
    return data ? <any>await RegistryEntry.ref(uuid).upsert(<any>data) : <any>await RegistryEntry.ref(uuid).get();
  }

  /**
   * Helper for upsert
   * @param uuid - the unique identifier
   * @param data - the data to process
   * @returns the result
   */
  static async put<K = any>(uuid: string, data: K): Promise<K & RegistryEntry> {
    return <any>await RegistryEntry.ref(uuid).upsert(<any>data);
  }

  /**
   * Delete a registry entry by UUID
   * @param uuid - the unique identifier
   * @returns the result
   */
  static async delete(uuid: string) {
    return await RegistryEntry.ref(uuid).delete();
  }

  /**
   * Check if a registry entry exists
   * @param uuid - the unique identifier
   * @returns the result
   */
  static exists(uuid: string) {
    return RegistryEntry.ref(uuid).exists();
  }

  /**
   * Perform a conditional patch
   * @param uuid - the unique identifier
   * @param patch - the patch to apply
   * @param conditionField - the condition field name
   * @param conditionValue - the condition value
   * @returns the result
   */
  static patch(uuid: string, patch: any, conditionField: string, conditionValue: any) {
    // @ts-ignore
    return RegistryEntry.ref(uuid).patch(patch, <any>conditionField, conditionValue);
  }
}

/**
 * Use the registry
 * @returns the result
 */
export function useRegistry() {
  return RegistryEntry;
}
