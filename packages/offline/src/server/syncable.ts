/**
 * Implemented by models listed in `SyncService.models`: `_rev` is the object revision the SyncService maintains,
 * declared so the compiler puts it in the model schema
 */
export interface Syncable {
  /**
   * Revision, incremented by the SyncService on every write
   * @readOnly
   */
  _rev?: number;

  /**
   * Attributes `canAct(context, "get")` reads, kept in the change log when the object is deleted
   *
   * They tell which callers could read the object, the only ones told that it is gone. Nothing else is kept: a
   * `canAct` that reads another attribute refuses, and the clients drop the object at their next resync. By default
   * the owner and the `public` flag of an `OwnerModel`, nothing for the other models.
   * @returns the attribute names, an empty list to keep nothing
   */
  getTombstoneAttributes?(): string[];
}
