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
   * They tell which callers could read the object, the only ones told at once that it is gone. The permission is asked
   * on an object that only has these attributes and the primary key: any other access refuses the caller, and so does
   * an enumeration of the attributes (`Object.keys`, a spread, `toDTO()`). Without this method nothing is kept and no
   * caller is told. The clients that are not told drop the object at their next resync, see `resyncInterval`.
   *
   * The values are stored as JSON: a `Map` or a `Set` is not kept.
   * @returns the attribute names, an empty list when the permission reads none
   */
  getTombstoneAttributes?(): string[];
}
