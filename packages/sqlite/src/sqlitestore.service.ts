import { Command, useOperationTransaction, WebdaError } from "@webda/core";
import type { MigratableStore } from "@webda/core";
import { SQLStore, SQLStoreParameters, serializedClient } from "@webda/sql";
import type { SQLClient, SQLDialect, SQLTransactionConnection, SQLTransactionState } from "@webda/sql";
import type { SQLiteConnectionParameters, SQLitePersistence } from "./connection.js";
import { acquireDatabase, releaseDatabase } from "./dbregistry.js";
import type { SQLiteHandle } from "./dbregistry.js";
import { SQLiteDialect } from "./dialect.js";

/**
 * Parameters of SQLiteStore: the SQLStore tables plus the shared SQLite connection parameters
 */
export class SQLiteStoreParameters extends SQLStoreParameters implements SQLiteConnectionParameters {
  /**
   * Omitted: in-memory database, lost on stop() (like MemoryStore without persistence)
   * Set: file database, every committed write is durable
   */
  persistence?: SQLitePersistence;
  /**
   * PRAGMA busy_timeout in ms
   * @default 5000
   */
  busyTimeout?: number;
  /**
   * Extra PRAGMAs run on open, e.g. { cache_size: -64000 }
   */
  pragmas?: Record<string, string | number>;

  /**
   * @override
   * @param params - raw parameters
   * @returns this
   */
  load(params: any): this {
    super.load(params);
    this.busyTimeout ??= 5000;
    return this;
  }
}

/**
 * Store models as JSON documents inside a SQLite database (in memory, or in a file with `persistence.path`), using
 * Node's built-in node:sqlite (Node >= 22.13)
 *
 * `DatabaseSync` is synchronous: each statement blocks the event loop. Fits development, tests, CLI tools and small
 * single-node applications; use PostgresStore for heavy concurrent traffic.
 *
 * With `transaction: "operation"`, the services of a database share its single connection: an open transaction holds
 * it until the operation ends, the statements of the other async chains wait (transactions are serialized) and the
 * services of the same database used by the operation (another store, a SQLiteQueue) take part in its transaction.
 *
 * @WebdaModda
 */
export class SQLiteStore<K extends SQLiteStoreParameters = SQLiteStoreParameters>
  extends SQLStore<K>
  implements MigratableStore
{
  /**
   * Handle
   */
  protected handle?: SQLiteHandle;

  /**
   * @override
   */
  protected createDialect(): SQLDialect {
    return new SQLiteDialect();
  }

  /**
   * Get the client, undefined while the store is not initialized
   * @returns the client, undefined while the store is not initialized
   */
  getClient(): SQLClient | undefined {
    // In a transaction of the database: its connection. Otherwise every statement of the handle goes through its
    // mutex: a relational store transaction on the same database never has another service's statement land inside it
    return (
      this.getTransactionClient() ?? (this.handle ? serializedClient(this.handle.client, this.handle.mutex) : undefined)
    );
  }

  /**
   * Get the shared database handle, undefined while the store is not initialized
   * @returns the shared database handle, undefined while the store is not initialized
   */
  getHandle(): SQLiteHandle | undefined {
    return this.handle;
  }

  /**
   * One transaction per database: the stores sharing it share the transaction
   * @override
   */
  protected transactionKey(): string {
    return `sql.tx.sqlite:${this.handle?.key ?? this.getName()}`;
  }

  /**
   * Hold the shared connection for the transaction and BEGIN on it
   *
   * `BEGIN IMMEDIATE` takes the write lock at once (a deferred transaction upgrading later could fail with
   * SQLITE_BUSY against another process); a read-only database begins a deferred transaction.
   * @param state - the transaction state the connection is opened for
   * @override
   */
  protected async openTransaction(state: SQLTransactionState): Promise<SQLTransactionConnection> {
    const handle = this.handle;
    if (!handle) {
      throw new WebdaError.CodeError("SQLITE_NOT_INITIALIZED", `SQLiteStore ${this.getName()} is not initialized`);
    }
    const key = this.transactionKey();
    // Under the mutex of the handle: a relational store transaction (`transact`) holds it while open, so BEGIN never
    // runs inside one. The chain of the transaction never takes the mutex again: its statements run on this connection
    const release = await handle.mutex.run(async () => {
      const free = await handle.client.acquireExclusive(() => useOperationTransaction()?.get(key) === state);
      try {
        handle.db.exec(handle.readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
      } catch (err) {
        free();
        throw err;
      }
      return free;
    });
    return {
      client: handle.client,
      commit: async () => {
        handle.db.exec("COMMIT");
      },
      rollback: async () => {
        // A failed COMMIT may have ended the transaction already (isTransaction exists from Node 22.16)
        if ((handle.db as { isTransaction?: boolean }).isTransaction !== false) {
          handle.db.exec("ROLLBACK");
        }
      },
      release: () => {
        release();
        // Wake the readers that skipped the rows of the transaction (SQLitePubSub)
        handle.events.emit("released");
      }
    };
  }

  /**
   * Open the database of the parameters and prepare its tables
   * @param params - the parameters, read to be followed
   * @returns what closes it
   */
  protected async connect(params: K): Promise<() => void> {
    this.handle = await acquireDatabase(params, this.getName());
    // Another database does not have the tables created in the former one
    this.tablesReady.clear();
    try {
      await this.checkTable();
    } catch (err) {
      this.disconnect();
      throw err;
    }
    return () => this.disconnect();
  }

  /**
   * Release the database: it closes when no other service uses it
   */
  protected disconnect(): void {
    if (this.handle) {
      releaseDatabase(this.handle);
      this.handle = undefined;
    }
  }

  /**
   * @override
   */
  async init(): Promise<this> {
    await this.parameters.with(params => this.connect(params));
    await super.init();
    return this;
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    this.disconnect();
    await super.stop();
  }

  /**
   * Rewrite the Webda 3 types of the store to their Webda 4 identifiers
   * @param dryRun - only count the rows to migrate, write nothing
   * @param batch - rows per page
   * @param allowUnknown - exit with 0 even when rows keep an unknown or ambiguous type
   * @param untypedModel - model of the untyped rows of a storage shared by several models
   * @param confirmUntyped - write this model on the rows it recognizes, only print them otherwise
   * @returns the exit code
   */
  @Command("migrate", {
    description: "Rewrite the Webda 3 types of the stores to their Webda 4 identifiers",
    phase: "initialized"
  })
  async migrate(
    /** @description Only count the rows to migrate, write nothing */
    dryRun: boolean = false,
    /** @description Rows per page */
    batch: number = 500,
    /** @description Exit with 0 even when rows keep an unknown or ambiguous type */
    allowUnknown: boolean = false,
    /** @description Model of the rows without type, in a storage shared by several models: only print what it would do */
    untypedModel?: string,
    /** @description Write the model given by --untyped-model on the rows it recognizes */
    confirmUntyped: boolean = false
  ): Promise<number> {
    return this.migrateCommand(dryRun, batch, allowUnknown, untypedModel, confirmUntyped);
  }
}

export default SQLiteStore;
