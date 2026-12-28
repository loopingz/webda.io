import { CoreModel } from "@webda/core";

/**
 * What is kept of a deleted object, to tell which callers could read it
 */
export interface Tombstone {
  /**
   * Identifier of the class of the object, the synced model or a subclass
   */
  model: string;
  /**
   * Primary key and the attributes named by `getTombstoneAttributes()`, as they were stored
   */
  attributes: { [key: string]: any };
  /**
   * Names of the attributes that were kept, also the ones that had no value: a permission reading another one refuses
   */
  names: string[];
}

/**
 * One write to a synced object, read by `Sync.Pull`
 *
 * Internal: never exposed through the DomainService operations
 * @WebdaModel
 * @WebdaPlural SyncChanges
 */
export class SyncChange extends CoreModel {
  /**
   * Storage namespace: an application record holding the key of one of these does not prevent its creation
   */
  static StorageNamespace = "SyncChange";
  /**
   * Sortable sequence: zero-padded epoch ms, per-process counter, instance id
   */
  seq: string;
  /**
   * Model identifier, e.g. `MyApp/Task`
   */
  subjectModel: string;
  /**
   * Canonical primary key (`serializeSubjectKey`)
   */
  subjectKey: string;
  /**
   * Revision after the write, when known
   */
  rev?: number;
  /**
   * Kind of write
   */
  op: "upsert" | "delete";
  /**
   * Mutation of a `Sync.Push` that made the write
   */
  mutationId?: string;
  /**
   * What a delete keeps of the object: only read to tell which callers could read it, so the others are not told
   * its key. It is deleted with the entry, after the retention, or by `SyncService.forget()`.
   * @serverOnly
   */
  tombstone?: Tombstone;
  /**
   * Time of the write
   */
  timestamp: Date;

  /**
   * The change log is never reachable by clients
   * @returns the refusal reason
   */
  static canAct(): string {
    return "SyncChange is internal";
  }
}
