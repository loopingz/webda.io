import { Counter, Histogram } from "../metrics/metrics.js";
import * as WebdaError from "../errors/errors.js";

import {
  registerRepository,
  setReadGrouping,
  setReadGroupScope,
  useRepository,
  type AbstractRepository,
  type AggregationOptions,
  type Model,
  type ModelClass,
  type PrimaryKey,
  type QueryExecutionInfo,
  type QueryMonitorOptions,
  type Repository
} from "@webda/models";
import { ServiceParameters } from "../services/serviceparameters.js";
import { Service } from "../services/service.js";
import * as WebdaQL from "@webda/ql";
import { useApplication, useModel, useModelId } from "../application/hooks.js";
import { useLog, useOutput } from "../loggers/hooks.js";
import type { WorkerLogLevel } from "@webda/workout";
import { useCore, useModelMetadata } from "../core/hooks.js";
import type { ModelMetadata } from "@webda/compiler";
import { randomUUID } from "node:crypto";
import { classifyStoredType, UNREADABLE, UNTYPED } from "../application/model-types.js";
import { checkRelations, logDiagnostic } from "../application/relations-check.js";
import { findKeyCollisions, type KeyCollision, type KeyspaceEntry } from "./keyspace-check.js";
import { useRegistry } from "../models/registry.model.js";
import {
  DEFAULT_MIGRATION_BATCH,
  DEFAULT_TYPE_CHECK_ROWS,
  DEFAULT_MIGRATION_LEASE,
  emptyProgress,
  emptyTableReport,
  formatMigrationReport,
  incrementCount,
  MigrationAlreadyRunning,
  migrationTotals,
  scanRawRows,
  classifyRow,
  summarizeStoredTypes,
  MigrationUnsupported,
  toMigrationProgress,
  type MigrationContext,
  type MigrationLease,
  type MigrationOptions,
  type MigrationPatcher,
  RawRowNotFound,
  type MigrationProgress,
  type MigrationReport,
  type RawPage,
  type RawPatch,
  type RawRow,
  type RawTable,
  type StoredTypeCounts,
  type TypeCheckSummary
} from "./migration.js";
import { useContext } from "../contexts/execution.js";
import { useOperationTransaction } from "../core/transactions.js";

// A read of the store runs for its caller: the links of two contexts, or of two transactions, are not read together
/**
 * Holds, on a context, what its reads are grouped with when it is not the context itself
 */
const READ_GROUP = Symbol.for("webda.readGroup");

/**
 * Group the reads of a context with those of the request it serves: a transport that runs several operations for one
 * request, each with its own context (GraphQL), still reads their objects together
 * @param context - the context of one operation
 * @param request - the context of the request
 */
export function shareReadGroup(context: object, request: object): void {
  context[READ_GROUP] = request[READ_GROUP] ?? request;
}

setReadGroupScope(() => {
  const context = useContext();
  return [context?.[READ_GROUP] ?? context, useOperationTransaction()];
});

/** Error thrown when an item is not found in a store */
export class StoreNotFoundError extends WebdaError.CodeError {
  /** Create a new StoreNotFoundError
   * @param uuid - the item primary key
   * @param storeName - the store name
   */
  constructor(uuid: PrimaryKey<any>, storeName: string) {
    super("STORE_NOTFOUND", `Item not found ${uuid} Store(${storeName})`);
  }
}

/** Error thrown when a conditional update fails due to a version/condition mismatch */
export class UpdateConditionFailError extends WebdaError.CodeError {
  /** Create a new UpdateConditionFailError
   * @param uuid - the item primary key
   * @param conditionField - the condition field name
   * @param condition - the expected condition value
   */
  constructor(uuid: PrimaryKey<any>, conditionField: string, condition: string | Date) {
    super(
      "STORE_UPDATE_CONDITION_FAILED",
      `UpdateCondition not met on ${uuid}.${conditionField} === ${
        condition instanceof Date ? condition.toISOString() : condition
      }`
    );
  }
}

/**
 * Event store interface
 */
interface EventStore {
  /**
   * Target object
   */
  object: Model;
  /**
   * Object id
   */
  object_id: PrimaryKey<any>;
  /**
   * Store emitting
   */
  store: Store;
}
/**
 * Event called before save of an object
 */
export interface EventStoreCreated extends EventStore {}

/**
 * Event called after delete of an object
 */
export interface EventStoreDeleted extends EventStore {}

/**
 * Event called after update of an object
 */
export interface EventStoreUpdated extends EventStore {
  /**
   * Update content
   */
  update: any;

  /**
   * Object uuid
   */
  object_id: PrimaryKey<any>;
  /**
   * Object before update
   */
  previous: any;
}
/**
 * Event called after patch update of an object
 */
export interface EventStorePatchUpdated extends EventStoreUpdated {}
/**
 * Event called after partial update of an object
 */
export interface EventStorePartialUpdated<T extends Model = Model> {
  /**
   * Object uuid
   */
  object_id: PrimaryKey<any>;
  /**
   * Emitting store
   */
  store: Store<any>;
  /**
   * Update date
   */
  updateDate?: Date;
  /**
   * Info on the update
   */
  partial_update: {
    /**
     * If incremental update
     */
    increments?: {
      /**
       * Increment value
       */
      value: number;
      /**
       * Property to increment
       */
      property: string;
    }[];
    /**
     * Add item to a collection
     */
    addItem?: {
      /**
       * Item to add
       */
      value: any;
      /**
       * Collection name
       */
      property: string;
      /**
       * Index to add
       */
      index: number;
    };
    /**
     * If this is a patch
     */
    patch?: any;
    /**
     * Delete an item from collection
     */
    deleteItem?: {
      /**
       * Collection name
       */
      property: string;
      /**
       * Index in the collection
       */
      index: number;
    };
    deleteAttribute?: string;
  };
}

/**
 * Represent a query result on the Store
 *
 * @internal — Store-internal type. App code queries via `Model.query()` / `useRepository(Model).query()`.
 */
export interface StoreFindResult<T> {
  /**
   * Current result objects
   */
  results: T[];
  /**
   * Continuation Token if more results are available
   */
  continuationToken?: string;
  /**
   * Remaining filtering to do as current store cannot filter
   *
   * If `true`, no more filtering is required apart from permissions
   * If `filter === undefined`, a full postquery filtering will happen
   * Otherwise filter.eval while be used on every results
   */
  filter?: WebdaQL.Expression | true;
}

/**
 * Store parameter
 *
 * @internal — Store configuration schema. Authored in `webda.config`/deployment
 * files; not consumed by app code directly.
 */
export class StoreParameters extends ServiceParameters {
  /**
   * Models managed by this Store.
   *
   * @default ["Webda/RegistryEntry"]
   */
  models?: string[];

  /**
   * Allow to load object that does not have the type data
   *
   * If set to true, then the Store will only managed the defined _model and no
   * model extending this one
   *
   * @default false
   */
  strict?: boolean;
  /**
   * Duration in ms above which a query is considered slow.
   * Set to 0 to disable slow query detection.
   *
   * @default 30000
   */
  slowQueryThreshold?: number;
  /**
   * Log level used for slow queries
   *
   * @default "WARN"
   */
  slowQueryLogLevel?: WorkerLogLevel;
  /**
   * Maximum length of the query string written to logs / events (longer queries are truncated)
   *
   * @default 1024
   */
  slowQueryMaxLength?: number;
  /**
   * What to do when an aggregation on this store cannot run natively and must
   * stream every matching object through memory
   *
   * @default "warn"
   */
  aggregationFallback?: "allow" | "warn" | "deny";
  /**
   * Maximum number of groups an aggregation may produce without LIMIT (or in memory)
   *
   * @minimum 1
   * @default 10000
   */
  maxGroups?: number;
  /**
   * Startup check of the stored types: one WARN listing the legacy, untyped and unknown types found
   */
  typeCheck?: {
    /**
     * Whether enabled is enabled
     * @default true
     */
    enabled?: boolean;
    /**
     * Rows scanned at most by stores without a native count; beyond, the counts are "at least"
     *
     * @default 10000
     */
    maxRows?: number;
  };
  /**
   * Disable default memory cache
   */
  noCache?: boolean;
  /**
   * Read with one request the links and references to the models of this store that are resolved in the same tick
   *
   * Set to false to read each of them on its own, as `repository.get()` does.
   *
   * @default true
   */
  groupReads?: boolean;

  /**
   * Load store parameters with defaults for models, strict mode and the startup type check
   * @param params - the service parameters
   * @returns the result
   */
  load(params: any) {
    // REFACTOR >= 5
    if (params.expose) {
      throw new Error("Expose is not supported anymore, use DomainService instead");
    }
    // END_REFACTOR
    super.load(params);

    // Deprecation mapping: model + additionalModels → models[]
    const hasModels = Array.isArray(params.models);
    const hasModel = typeof params.model === "string";
    // Presence check (not length) used for the conflict guard so that
    // `{ models: [...], additionalModels: [] }` is still detected as ambiguous.
    const hasAdditionalKey = Array.isArray(params.additionalModels);
    // Length check used for the deprecation branch: an empty additionalModels
    // alongside a bare `model` is unambiguous and should not warn on its own.
    const hasAdditional = hasAdditionalKey && params.additionalModels.length > 0;

    if (hasModels && (hasModel || hasAdditionalKey)) {
      throw new Error(
        "StoreParameters: `models` and `model`/`additionalModels` are mutually exclusive — ambiguous configuration"
      );
    }

    if (hasModels) {
      this.models = [...params.models];
    } else if (hasModel || hasAdditional) {
      useLog(
        "WARN",
        `StoreParameters: \`model\` and \`additionalModels\` are deprecated. Use \`models: [...]\` instead.`
      );
      this.models = [params.model ?? "Webda/RegistryEntry", ...(params.additionalModels ?? [])];
    } else {
      this.models = ["Webda/RegistryEntry"];
    }

    this.typeCheck = { enabled: true, maxRows: 10000, ...(this.typeCheck ?? {}) };
    return this;
  }
}

/**
 * Aggregate `Store.*` event map.
 *
 * @internal — Store-internal type. App code listens on typed repository events
 * via `useRepository(Model).on("Created" | "Updated" | ...)`.
 */
export type StoreEvents = {
  "Store.PartialUpdated": EventStorePartialUpdated;
  "Store.Created": EventStoreCreated;
  "Store.PatchUpdated": EventStorePatchUpdated;
  "Store.Updated": EventStoreUpdated;
  "Store.Deleted": EventStoreDeleted;
  "Store.SlowQuery": QueryExecutionInfo & { store: string };
};

/**
 * This class handle NoSQL storage and mapping (duplication) between NoSQL object
 *
 * It emits events :
 *   Store.Save: Before saving the object
 *   Store.Saved: After saving the object
 *   Store.Update: Before updating the object
 *   Store.Updated: After updating the object
 *   Store.Delete: Before deleting the object
 *   Store.Deleted: After deleting the object
 *   Store.Get: When getting the object
 *   Store.Action: When an action will be done on an object
 *   Store.Actioned: When an action has been done on an object
 *   Store.SlowQuery: When a query takes longer than slowQueryThreshold
 *
 * @internal — Subclassed by store packages only. App code never references a
 * Store directly: use `useRepository(Model)` or static model methods
 * (`Model.create()`, `Model.query()`, `Model.ref()`).
 * @category CoreServices
 */
abstract class Store<K extends StoreParameters = StoreParameters, E extends StoreEvents = StoreEvents> extends Service<
  K,
  E
> {
  /** All model classes managed by this store. Index 0 is the legacy "primary" model. */
  _models: ModelClass[] = [];
  /** Metadata for each model in `_models`, keyed by Identifier. */
  _modelMetadatas: Map<string, ModelMetadata> = new Map();
  /** Store the manager hierarchy with their depth */
  _modelsHierarchy: { [key: string]: number } = {};
  /** Models no store lists, served by this one: set on the `Registry` by {@link computeStores} */
  _fallbackModels: ModelClass[] = [];
  /** MigrationStore currently wrapping this store as source or target */
  _migratedBy?: Store;

  /**
   * Override the resolved model class for this store at runtime, so test fixtures can substitute a
   * subclass with extra fields in place of the configured model. The framework never calls it.
   * @param model - the substitute model class
   */
  setModelDefinitionHelper(model: ModelClass): void {
    this._models[0] = model;
  }
  /**
   * Add metrics counter
   * ' UNION SELECT name, tbl_name as email, "" as col1, "" as col2, "" as col3, "" as col4, "" as col5, "" as col6, "" as col7, "" as col8 FROM sqlite_master --
   * {"email":"' UNION SELECT name as profileImage, tbl_name as email, '' AS column3 FROM sqlite_master --","password":"we"}
   */
  declare metrics: {
    operations_total: Counter;
    slow_queries_total: Counter;
    queries: Histogram;
  };

  /**
   * The store listing a model (or its closest ancestor) in its `models`
   * @param model - the model
   * @param stores - the candidate stores, every store of the application by default
   * @returns the store, undefined when none lists it (the `Registry` serves it)
   */
  static claimingStore(model: ModelClass, stores?: Store[]): Store | undefined {
    let currentValue = -1;
    let currentStore: Store | undefined;
    const candidateStores = stores ?? Object.values(useCore().getServices()).filter(s => s instanceof Store);
    for (const store of candidateStores) {
      if (
        store._migratedBy &&
        candidateStores.includes(store._migratedBy) &&
        store._migratedBy.handleModel(model) >= 0
      ) {
        continue;
      }
      const value = store.handleModel(model);
      if (value < 0 || (value > currentValue && currentValue !== -1)) {
        continue;
      }
      currentValue = value;
      currentStore = store;
    }
    return currentStore;
  }

  /**
   * The store serving a model: the one listing it, else the `Registry`
   * @param model - the model
   * @returns the store, undefined before the `Registry` exists
   */
  static storeOf(model: ModelClass): Store | undefined {
    return Store.claimingStore(model) ?? useCore().getService<Store>("Registry");
  }

  /**
   * Compute and register repositories for all known models based on available stores.
   *
   * Called from `Store.init()` so each store's init triggers a recompute.
   * Cannot be cached: the FIRST store to init (typically `Registry`) would
   * claim every model with its fallback repository, and subsequent
   * stores wouldn't get a chance to claim their configured models.
   * Re-running is idempotent — `registerRepository` overwrites map entries
   * in place, and the resolution loop is deterministic per current
   * service/model state.
   */
  static computeStores() {
    // Gather all stores and register Repository
    const stores = Object.values(useCore().getServices()).filter(s => s instanceof Store);
    const models = Object.values(useApplication().getModels());
    const registry = useCore().getService<Store>("Registry");
    const modelStores = new Map<string, Store>();
    const storeModels = new Map<Store, ModelClass[]>();
    stores.forEach(store => store.linkReaders.clear());
    // Check each available models
    for (const model of models) {
      // Model can be null?
      if (!model) continue;
      if (!model.Metadata || !Array.isArray(model.Metadata.PrimaryKey)) {
        useLog("WARN", `${useModelId(model)} does not have Metadata or PrimaryKey defined`);
        continue;
      }
      let currentStore = Store.claimingStore(model, stores);
      if (!currentStore) {
        useLog("TRACE", `${useModelId(model)} fallback to Registry store`);
        currentStore = registry;
      }
      const listing = stores.filter(
        store => store.handleModel(model) === 0 && !(store._migratedBy && stores.includes(store._migratedBy))
      );
      if (listing.length > 1) {
        Store.warnOnce(
          `${useModelId(model)} is in the \`models\` of ${listing.map(store => store.getName()).join(", ")}: ` +
            `${currentStore.getName()} serves it, keep it in one store only`
        );
      }
      modelStores.set(useModelId(model), currentStore);
      if (!storeModels.has(currentStore)) storeModels.set(currentStore, []);
      storeModels.get(currentStore)!.push(model);
      // Register the repository
      const repository = currentStore.getRepository(model);
      (repository as any)._store = currentStore;
      // Optional: repositories of third-party stores may predate aggregation
      repository.configureAggregation?.(currentStore.getAggregationOptions());
      repository.configureMonitoring?.(currentStore.getQueryMonitorOptions());
      registerRepository(model, repository as any);
      // A model may register a wrapper of the repository: the links read through it
      for (const reader of [repository, useRepository(model)] as Repository<any>[]) {
        currentStore.linkReaders.add(reader);
        setReadGrouping(reader, currentStore.groupReads);
      }
      useLog("DEBUG", `${useModelId(model)} using store ${currentStore.getName()}`);
    }

    for (const store of stores) {
      store._fallbackModels = (storeModels.get(store) ?? []).filter(model => store.handleModel(model) < 0);
    }

    // Store routing validation (R4 level + R5)
    const app = useApplication();
    const diagnostics = checkRelations(app.getModels(), {
      isFinalModel: (id: string) => app.isFinalModel(id),
      getStore: (id: string) => {
        if (modelStores.has(id)) return modelStores.get(id);
        try {
          const m = useModel(id);
          const resolvedId = useModelId(m);
          return modelStores.get(resolvedId) ?? (m as any).getRepository?.()?._store;
        } catch {
          return undefined;
        }
      },
      getStoreName: (store: any) => store?.getName?.() || "Registry"
    });
    for (const d of diagnostics) {
      logDiagnostic(d);
    }

    // Unrelated models whose natural keys share a keyspace take the keys of each other
    for (const [store, storedModels] of storeModels) {
      for (const collision of store.checkKeys(storedModels)) {
        const message = `Store ${store.getName()}: ${collision.models.join(", ")} share the keyspace "${collision.keyspace}" with natural primary keys: an object cannot be created under a key another model uses ("Already exists"). Route them to separate stores.`;
        Store.warnOnce(message);
      }
    }
  }

  /**
   * Warnings already logged: `computeStores` runs on each store init
   */
  private static loggedWarnings = new Set<string>();

  /**
   * Log a warning of {@link computeStores} the first time only
   * @param message - the warning
   */
  private static warnOnce(message: string): void {
    if (Store.loggedWarnings.has(message)) return;
    Store.loggedWarnings.add(message);
    useLog("WARN", message);
  }

  /**
   * Retrieve the Models and build the models hierarchy map.
   *
   * Walks `parameters.models[]` (the canonical flat list introduced in Task 1).
   * If the list is empty or contains only the default "Webda/RegistryEntry"
   * fallback, the hierarchy stays empty and the store will not claim any model
   * — preserving the pre-migration fallback behaviour for test-only stores.
   * @throws FatalInitError when an entry names no model of the application
   */
  protected computeModels(): void {
    const ids = this.parameters.models ?? [];
    // Empty / default RegistryEntry → leave hierarchy empty (preserves test-only / fallback behaviour).
    const isOnlyDefault = ids.length === 1 && ids[0] === "Webda/RegistryEntry";
    if (ids.length === 0 || isOnlyDefault) {
      return;
    }

    this._models = [];
    this._modelMetadatas = new Map();
    this._modelsHierarchy = {};

    // Subclasses in ModelMetadata are resolved to ModelClass objects at runtime
    // (see Application.setModelMetadata). Accept both string IDs and ModelClass
    // references so the hierarchy is keyed by string identifier throughout.
    const recursive = (subclasses: (string | ModelClass)[], depth: number) => {
      for (const entry of subclasses) {
        let subModel: ModelClass | undefined;
        let subId: string | undefined;
        if (typeof entry === "string") {
          subId = entry;
          try {
            subModel = useModel(entry);
          } catch {
            continue;
          }
        } else {
          subModel = entry as ModelClass;
          subId = useModelId(subModel);
        }
        if (!subId || !subModel) continue;
        this._modelsHierarchy[subId] = Math.min(depth, this._modelsHierarchy[subId] ?? depth);
        const subMeta = useModelMetadata(subModel);
        if (!subMeta) continue;
        recursive(subMeta.Subclasses ?? [], depth + 1);
      }
    };

    const unknown: string[] = [];
    for (const id of ids) {
      let model: ModelClass | undefined;
      try {
        model = useModel(id);
      } catch {
        model = undefined;
      }
      if (!model) {
        unknown.push(`"${id}"`);
        continue;
      }
      const meta = useModelMetadata(model);
      if (!meta) {
        useLog("WARN", `Store ${this.getName?.() ?? "unknown"}: model metadata not found for ${id}`);
        continue;
      }
      this._models.push(model);
      this._modelMetadatas.set(meta.Identifier, meta);
      this._modelsHierarchy[meta.Identifier] = 0;
      if (!this.parameters.strict) {
        recursive(meta.Subclasses ?? [], 1);
      }
    }
    if (unknown.length > 0) {
      // Their objects would go to the default store
      throw new WebdaError.FatalInitError(
        `Store ${this.getName()}: \`models\` names no model of the application with ${unknown.join(", ")}: use the ` +
          `identifier of each model, patterns are not supported`
      );
    }
  }

  /**
   * @override
   */
  resolve(): this {
    super.resolve();
    // The repositories are given to the models once: another store would not have the objects already written
    this.computeModels();
    this.parameters.with(({ groupReads }) => {
      this.groupReads = groupReads !== false;
      this.linkReaders.forEach(reader => setReadGrouping(reader, this.groupReads));
    });
    return this;
  }

  /**
   * Whether the links to the models of this store are read together, see `StoreParameters.groupReads`
   */
  protected groupReads: boolean = true;

  /**
   * The repositories the links to the models of this store are read through
   */
  protected linkReaders = new Set<Repository<any>>();

  /**
   * Query monitor options applied to the repositories of this store
   * @returns the options for repository query monitoring
   */
  getQueryMonitorOptions(): QueryMonitorOptions {
    return {
      onQuery: info => this.onQueryExecuted(info),
      warn: message => this.log("WARN", message)
    };
  }

  /**
   * Handle query execution reported by a repository
   * @param info - the execution information
   */
  onQueryExecuted(info: QueryExecutionInfo): void {
    try {
      this.metrics.queries?.labels?.({ operation: info.operation, model: info.model })?.observe(info.duration);
    } catch {
      // Ignore metric errors
    }
    const threshold = this.parameters.slowQueryThreshold;
    if (threshold && threshold > 0 && info.duration >= threshold) {
      try {
        this.metrics.slow_queries_total?.labels?.({ operation: info.operation, model: info.model })?.inc();
      } catch {
        // Ignore metric errors
      }
      this.logSlowQuery(info);
    }
  }

  /**
   * Log a slow query and emit the Store.SlowQuery event
   * @param info - execution details of the query
   */
  logSlowQuery(info: QueryExecutionInfo) {
    const maxLen = this.parameters.slowQueryMaxLength ?? 1024;
    const query = info.query && info.query.length > maxLen ? info.query.slice(0, maxLen) + "..." : info.query;
    const level = this.parameters.slowQueryLogLevel ?? "WARN";
    const duration = Math.round(info.duration);
    const bracketParts: string[] = [];
    if (info.count !== undefined) {
      bracketParts.push(`${info.count} result${info.count === 1 ? "" : "s"}`);
    }
    if (info.paginated) {
      bracketParts.push("paginated");
    }
    if (info.error) {
      bracketParts.push(`error: ${info.error.message}`);
    }
    const bracket = bracketParts.length > 0 ? ` [${bracketParts.join(", ")}]` : "";
    useLog(
      level,
      `Slow query on store ${this.getName()} (${info.model}, ${info.operation}) took ${duration}ms${bracket}: ${query}`
    );
    this.emit("Store.SlowQuery", {
      ...info,
      query,
      store: this.getName()
    });
  }

  /**
   * @override
   */
  isCritical(): boolean {
    return true;
  }

  /**
   * Release what the failed `init()` opened, then initialize the store again
   * @override
   */
  async retryInit(): Promise<this> {
    await this.stop();
    return this.init();
  }

  /**
   * Initialize the store
   * @returns this for chaining
   */
  async init(): Promise<this> {
    Store.computeStores();
    await super.init();
    try {
      await this.checkStoredTypes();
    } catch (err) {
      // The check informs, it never fails startup
      this.log("WARN", `Cannot check the stored types of ${this.getName()}: ${err?.message ?? err}`);
    }
    return this;
  }

  /**
   * @override
   */
  initMetrics(): void {
    super.initMetrics();
    this.metrics.operations_total = this.getMetric(Counter, {
      name: "operations_total",
      help: "Operations counter for this store",
      labelNames: ["operation"]
    });
    this.metrics.slow_queries_total = this.getMetric(Counter, {
      name: "slow_queries_total",
      help: "Number of slow queries encountered",
      labelNames: ["operation", "model"]
    });
    // this.metrics.cache_invalidations = this.getMetric(Counter, {
    //   name: "cache_invalidations",
    //   help: "Number of cache invalidation encountered"
    // });
    // this.metrics.cache_hits = this.getMetric(Counter, {
    //   name: "cache_hits",
    //   help: "Number of cache hits"
    // });
    this.metrics.queries = this.getMetric(Histogram, {
      name: "queries",
      help: "Query duration",
      labelNames: ["operation", "model"],
      buckets: [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000]
    });
  }

  /**
   * All models managed by this store.
   * @returns the array of model classes managed by this store
   */
  getModels(): ModelClass[] {
    return this._models;
  }

  /**
   * Models whose objects this store keeps: the ones it lists, their subclasses, and the ones falling back to it
   * @returns the models known to the application
   */
  getServedModels(): ModelClass[] {
    const listed = Object.keys(this._modelsHierarchy ?? {}).flatMap(id => {
      try {
        return [useModel(id) as unknown as ModelClass];
      } catch {
        return [];
      }
    });
    return [...new Set([...listed.filter(Boolean), ...(this._fallbackModels ?? [])])];
  }

  /**
   * Whether a row whose type is not known can be given to a model
   *
   * The key of the row must be the one the model computes from its fields, and every attribute the model requires must
   * be there. In a table where the framework keeps records, no other model of the table may recognize the row: a
   * record holding an identity or a token must not become the one of the application.
   * @param model - the model
   * @param row - the row
   * @param models - the models keeping their rows in the table
   * @returns true when the row is recognized
   */
  protected recognizesRow(model: ModelClass, row: RawRow, models: ModelClass[]): boolean {
    const data = row.data.$serializer ? row.data.value : row.data;
    const matches = (candidate: ModelClass) => {
      const { PrimaryKey, Schemas } = useModelMetadata(candidate);
      const required: string[] = (Schemas?.Stored as any)?.required ?? [];
      return (
        PrimaryKey.length > 0 &&
        [...PrimaryKey, ...required].every(field => data?.[field] !== undefined && data[field] !== null) &&
        (this.getRepository(candidate) as unknown as AbstractRepository<any>).isKeyOf(data, row.key)
      );
    };
    if (!matches(model)) {
      return false;
    }
    const framework = models.some(shared => {
      const { Identifier, Import } = useModelMetadata(shared);
      return (shared as any).StorageNamespace || (Identifier.startsWith("Webda/") && Import);
    });
    return (
      !framework ||
      // An object of the model is one of its ancestors too
      !models.some(other => other !== model && !((model as any).prototype instanceof (other as any)) && matches(other))
    );
  }

  /**
   * Tables of this store for raw access, each with the model owning its untyped rows
   *
   * Stores without raw access return undefined: `webda migrate` and the startup type check skip them.
   * @returns the tables, or undefined when the store has no raw access
   */
  getRawTables(): RawTable[] | undefined {
    return undefined;
  }

  /**
   * Read a page of raw rows of a table: no type filter, no hydration
   * @param _table - table name, from {@link getRawTables}
   * @param _batchSize - rows per page
   * @param _token - token of the previous page
   * @returns the page
   */
  async rawPages(_table: string, _batchSize: number, _token?: string): Promise<RawPage> {
    throw new MigrationUnsupported(this.getName());
  }

  /**
   * Set top-level fields of a raw row: no type filter, no hydration, no event
   * @param _table - table name, from {@link getRawTables}
   * @param _key - storage key of the row
   * @param _patch - fields to set
   */
  async rawPatch(_table: string, _key: string, _patch: RawPatch): Promise<void> {
    throw new MigrationUnsupported(this.getName());
  }

  /**
   * Model owning the untyped rows of a single-table store: the first model of `models`
   * @returns the model, undefined when unknown
   */
  protected getTableRoot(): ModelClass | undefined {
    if (this._models[0]) return this._models[0];
    const identifier = this.parameters?.models?.[0];
    if (!identifier) return undefined;
    try {
      return useModel(identifier);
    } catch {
      return undefined;
    }
  }

  /**
   * Refuse a table that is not the single table of this store
   * @param table - the requested table
   */
  protected checkSingleTable(table: string): void {
    if (table !== this.getName()) {
      throw new Error(`Unknown table ${table} in store ${this.getName()}`);
    }
  }

  /**
   * Return the Registry entry of the migration
   * @param name - migration name
   * @returns the Registry entry of the migration
   */
  protected migrationId(name: string): string {
    return `storeMigration.${this.getName()}.${name}`;
  }

  /**
   * Get the stored progress, undefined when the migration never ran
   * @param name - migration name
   * @returns the stored progress, undefined when the migration never ran
   */
  async getMigrationProgress(name: string): Promise<MigrationProgress | undefined> {
    const id = this.migrationId(name);
    if (!(await useRegistry().exists(id))) {
      return undefined;
    }
    return toMigrationProgress(await useRegistry().get(id));
  }

  /**
   * Forget the progress of a migration: the next run starts over
   * @param name - migration name
   */
  async deleteMigrationProgress(name: string): Promise<void> {
    const id = this.migrationId(name);
    if (await useRegistry().exists(id)) {
      await useRegistry().delete(id);
    }
  }

  /**
   * Take the lease of a migration: free, or expired (a crashed runner)
   * @param name - migration name
   * @param leaseDuration - lease duration in ms
   * @returns the lease
   * @throws MigrationAlreadyRunning when another runner holds a live lease
   */
  protected async acquireMigrationLease(
    name: string,
    leaseDuration: number = DEFAULT_MIGRATION_LEASE
  ): Promise<MigrationLease> {
    const registry = useRegistry();
    const id = this.migrationId(name);
    const owner = randomUUID();
    if (!(await registry.exists(id))) {
      try {
        await (registry as any).create({ uuid: id, ...emptyProgress() });
      } catch {
        // Another runner created it first: the conditional patch below decides
      }
    }
    const entry: any = await registry.get(id);
    const current = Number(entry.leaseUntil ?? 0);
    const now = Date.now();
    if (current > now) {
      throw new MigrationAlreadyRunning(id, entry.owner, current);
    }
    const leaseUntil = now + leaseDuration;
    try {
      await registry.patch(id, { leaseUntil, owner }, "leaseUntil", entry.leaseUntil);
    } catch (err) {
      const competitor = await this.competingMigrationLease(id, entry.owner, Number(entry.leaseUntil ?? 0), owner);
      if (competitor) throw new MigrationAlreadyRunning(id, competitor.owner, competitor.leaseUntil);
      throw err;
    }
    return { id, owner, leaseUntil, leaseDuration, progress: toMigrationProgress(entry) };
  }

  /**
   * After a failed conditional patch, tell a competing runner from any other Registry failure
   * @param id - Registry entry of the migration
   * @param owner - lease owner the patch expected
   * @param leaseUntil - lease end the patch expected
   * @param self - owner of this runner: a lease it holds is not a competitor's
   * @returns the lease of another runner when the lease changed under the patch, undefined otherwise (the entry is
   *   unchanged, held by this runner, or cannot be read)
   */
  protected async competingMigrationLease(
    id: string,
    owner: string | undefined,
    leaseUntil: number,
    self: string
  ): Promise<{ owner?: string; leaseUntil: number } | undefined> {
    let latest: any;
    try {
      latest = await useRegistry().get(id);
    } catch {
      return undefined;
    }
    const latestUntil = Number(latest?.leaseUntil ?? 0);
    if (latest?.owner === self || (latest?.owner === owner && latestUntil === leaseUntil)) {
      return undefined;
    }
    return { owner: latest?.owner, leaseUntil: latestUntil };
  }

  /**
   * Save the progress and renew the lease, conditionally on the lease this runner holds
   * @param lease - the lease
   * @param update - progress fields to set
   * @throws MigrationAlreadyRunning when the lease was taken over, the Registry error otherwise
   */
  protected async saveMigrationProgress(lease: MigrationLease, update: Partial<MigrationProgress>): Promise<void> {
    // Always a new value: a runner that lost its lease fails the condition
    const leaseUntil = Math.max(Date.now() + lease.leaseDuration, lease.leaseUntil + 1);
    const progress: MigrationProgress = {
      ...lease.progress,
      ...update,
      updatedAt: Date.now(),
      leaseUntil,
      owner: lease.owner
    };
    try {
      await useRegistry().patch(lease.id, progress, "leaseUntil", lease.leaseUntil);
    } catch (err) {
      const competitor = await this.competingMigrationLease(lease.id, lease.owner, lease.leaseUntil, lease.owner);
      if (competitor) throw new MigrationAlreadyRunning(lease.id, competitor.owner, competitor.leaseUntil);
      throw err;
    }
    lease.leaseUntil = leaseUntil;
    lease.progress = progress;
  }

  /**
   * Renew the lease before writing a page
   * @param lease - the lease
   */
  protected async renewMigrationLease(lease: MigrationLease): Promise<void> {
    await this.saveMigrationProgress(lease, {});
  }

  /**
   * Release the lease, saving the last progress; a lease lost meanwhile is left to its new owner
   * @param lease - the lease
   * @param update - progress fields to set
   * @throws the Registry error when the release failed while the lease was still this runner's
   */
  protected async releaseMigrationLease(lease: MigrationLease, update: Partial<MigrationProgress> = {}): Promise<void> {
    const progress: MigrationProgress = {
      ...lease.progress,
      ...update,
      updatedAt: Date.now(),
      leaseUntil: 0,
      owner: lease.owner
    };
    try {
      await useRegistry().patch(lease.id, progress, "leaseUntil", lease.leaseUntil);
      lease.progress = progress;
      lease.leaseUntil = 0;
    } catch (err) {
      if (!(await this.competingMigrationLease(lease.id, lease.owner, lease.leaseUntil, lease.owner))) throw err;
      this.log("WARN", `Migration ${lease.id}: lease lost before release, the other runner owns the progress`);
    }
  }

  /**
   * Run a migration on every raw row of every table of the store, the rows the type filter excludes included
   *
   * Resumable: the progress is saved in the Registry after each page and an interrupted run continues from it.
   * Exclusive: a lease (renewed every page) makes a second runner fail fast with {@link MigrationAlreadyRunning}.
   * Idempotent: patchers return undefined for migrated rows, and a finished migration scans again on the next run.
   * @param name - migration name
   * @param patcher - computes the patch of a row
   * @param options - batch size, dry run, lease duration
   * @returns the report
   */
  async migration(name: string, patcher: MigrationPatcher, options: MigrationOptions = {}): Promise<MigrationReport> {
    const tables = this.getRawTables();
    if (!tables) {
      throw new MigrationUnsupported(this.getName());
    }
    const batchSize =
      Math.max(1, Math.floor(Number(options.batchSize ?? DEFAULT_MIGRATION_BATCH))) || DEFAULT_MIGRATION_BATCH;
    const dryRun = !!options.dryRun;
    const report: MigrationReport = { store: this.getName(), name, tables: {}, resumed: false, dryRun };
    let lease: MigrationLease | undefined;
    if (!dryRun) {
      lease = await this.acquireMigrationLease(name, options.leaseDuration);
    }
    let resumeTable: string | undefined;
    let resumeToken: string | undefined;
    if (lease) {
      const previous = lease.progress;
      if (!previous.done && previous.table !== undefined && tables.some(table => table.name === previous.table)) {
        report.resumed = true;
        report.tables = structuredClone(previous.tables);
        resumeTable = previous.table;
        resumeToken = previous.continuationToken;
      } else {
        lease.progress = emptyProgress();
      }
    }
    try {
      let reached = resumeTable === undefined;
      for (const table of tables) {
        let token: string | undefined;
        if (!reached) {
          if (table.name !== resumeTable) continue;
          reached = true;
          // Progress is saved after each page: no token means this table was finished
          if (resumeToken === undefined) continue;
          token = resumeToken;
        }
        const tableReport = (report.tables[table.name] ??= emptyTableReport());
        const context: MigrationContext = {
          change: (from, to) => incrementCount(tableReport.byChange, `${from} → ${to}`),
          unknown: type => incrementCount(tableReport.unknown, type)
        };
        do {
          const page = await this.rawPages(table.name, batchSize, token);
          const patches: { key: string; patch: RawPatch }[] = [];
          for (const row of page.rows) {
            tableReport.scanned++;
            const patch = await patcher(row, context);
            if (patch !== undefined) {
              tableReport.updated++;
              patches.push({ key: row.key, patch });
            }
          }
          if (lease && patches.length) {
            // A runner that lost its lease stops here, before writing
            await this.renewMigrationLease(lease);
            for (const { key, patch } of patches) {
              await this.rawPatch(table.name, key, patch).catch(err => {
                // Deleted since the page was read: nothing left to write
                if (!(err instanceof RawRowNotFound)) throw err;
              });
            }
          }
          token = page.continuationToken;
          if (lease) {
            await this.saveMigrationProgress(lease, {
              table: table.name,
              continuationToken: token,
              ...migrationTotals(report)
            });
          }
        } while (token);
      }
    } catch (err) {
      if (lease) {
        // The failure of the run wins over a failure to release
        await this.releaseMigrationLease(lease).catch(releaseError =>
          this.log("ERROR", `Migration ${lease.id}: cannot release the lease`, releaseError)
        );
      }
      throw err;
    }
    if (lease) await this.releaseMigrationLease(lease, { done: true, ...migrationTotals(report) });
    const totals = migrationTotals(report);
    this.log(
      "INFO",
      `Migration ${name}${dryRun ? " (dry run)" : ""}: ${totals.scanned} rows scanned, ${totals.updated} ${
        dryRun ? "to update" : "updated"
      }, ${totals.unknown} left untouched`
    );
    return report;
  }

  /**
   * Patcher of the built-in `types` migration: untyped rows get the table root identifier, legacy types their
   * current identifier; unknown, ambiguous and unreadable rows are counted and left as they are, and so are the
   * untyped rows of a table shared by several models, unless the model is named and recognizes them
   * @param untypedModel - identifier of the model of the untyped rows of the shared tables
   * @returns the patcher
   * @throws CodeError UNKNOWN_UNTYPED_MODEL when no shared table keeps the model
   */
  protected typesPatcher(untypedModel?: string): MigrationPatcher {
    const tables = this.getRawTables() ?? [];
    const named = untypedModel
      ? tables
          .filter(({ models }) => models && models.length > 1)
          .flatMap(({ models }) => models!)
          .find(model => useModelId(model) === untypedModel)
      : undefined;
    if (untypedModel && !named) {
      throw new WebdaError.CodeError(
        "UNKNOWN_UNTYPED_MODEL",
        `${untypedModel} is not one of the models sharing a collection of ${this.getName()}: run the command on ` +
          "the store that keeps it"
      );
    }
    return (row, context) => {
      if (row.unreadable) {
        context.unknown(UNREADABLE);
        return undefined;
      }
      const table = tables.find(({ name }) => name === row.table);
      const type = classifyRow(row.data.__type, table);
      if (type.kind === "unowned" && named && table!.models!.includes(named)) {
        const owned = classifyStoredType(row.data.__type, named);
        if (owned.to === untypedModel && this.recognizesRow(named, row, table!.models!)) {
          context.change(owned.from, owned.to!);
          return { __type: owned.to };
        }
      }
      switch (type.kind) {
        case "legacy":
        case "untyped":
          if (!type.to) return undefined;
          context.change(type.from, type.to);
          return { __type: type.to };
        case "unknown":
        case "ambiguous":
        case "unowned":
          context.unknown(type.from);
          return undefined;
        default:
          return undefined;
      }
    };
  }

  /**
   * Rewrite the Webda 3 types of every row to the current identifiers (the built-in `types` migration)
   *
   * Stores with a native bulk update override this method and return the same report.
   * @param options - batch size, dry run, lease duration, model of the untyped rows
   * @returns the report
   */
  async migrateTypes(options: MigrationOptions = {}): Promise<MigrationReport> {
    return this.migration("types", this.typesPatcher(options.untypedModel), options);
  }

  /**
   * Count the rows by stored `__type`, scanning at most `maxRows` rows
   *
   * Stores able to `GROUP BY` override it with an exact count.
   * @param maxRows - scan limit
   * @returns the counts
   */
  async countStoredTypes(maxRows: number): Promise<StoredTypeCounts> {
    const tables = this.getRawTables() ?? [];
    const result: StoredTypeCounts = { tables: {}, truncated: false };
    for (const table of tables) result.tables[table.name] = {};
    result.truncated = await scanRawRows(
      (table, size, token) => this.rawPages(table, size, token),
      tables,
      maxRows,
      row => {
        const key = row.unreadable
          ? UNREADABLE
          : typeof row.data.__type === "string" && row.data.__type !== ""
            ? row.data.__type
            : UNTYPED;
        incrementCount(result.tables[row.table], key);
      }
    );
    return result;
  }

  /**
   * Startup type check: one WARN when rows hold legacy, untyped or unknown types
   * @returns the summary, undefined when disabled or the store has no raw access
   */
  async checkStoredTypes(): Promise<TypeCheckSummary | undefined> {
    const tables = this.getRawTables();
    const options = this.parameters.typeCheck;
    if (!tables || options?.enabled === false) {
      return undefined;
    }
    const maxRows = options?.maxRows ?? DEFAULT_TYPE_CHECK_ROWS;
    const counts = await this.countStoredTypes(maxRows);
    const summary = summarizeStoredTypes(this.getName(), counts, tables, maxRows);
    if (summary.message) {
      this.log("WARN", summary.message);
    }
    return summary;
  }

  /**
   * Body of the `migrate` command of the stores: run the `types` migration and print its report
   *
   * Stores declare `@Command("migrate", { phase: "initialized" }) migrate(dryRun = false, batch = 500,
   * allowUnknown = false)` calling this method: composable commands pass their arguments by position.
   * @param dryRun - count, write nothing
   * @param batch - rows per page
   * @param allowUnknown - exit with 0 even when rows keep an unknown or ambiguous type
   * @param untypedModel - identifier of the model of the untyped rows of the tables shared by several models: what it
   *   would change is printed, and nothing is written without `confirmUntyped`
   * @param confirmUntyped - give the model to the rows it recognizes
   * @returns the exit code
   */
  async migrateCommand(
    dryRun: boolean = false,
    batch: number = DEFAULT_MIGRATION_BATCH,
    allowUnknown: boolean = false,
    untypedModel?: string,
    confirmUntyped: boolean = false
  ): Promise<number> {
    if (!this.getRawTables()) {
      this.log("WARN", `Store ${this.getName()} cannot run migrations yet: skipped`);
      return 0;
    }
    const options: MigrationOptions = {
      batchSize: Number(batch) || DEFAULT_MIGRATION_BATCH,
      ...(untypedModel ? { untypedModel } : {})
    };
    const preview = !!dryRun || !!untypedModel;
    let report = await this.migrateTypes({ ...options, dryRun: preview });
    useOutput(formatMigrationReport(report));
    if (preview && !dryRun) {
      if (confirmUntyped) {
        report = await this.migrateTypes({ ...options, dryRun: false });
        useOutput(formatMigrationReport(report));
      } else {
        this.log(
          "WARN",
          `Nothing was written: check that the rows above are objects of ${untypedModel}, as a wrong type cannot be ` +
            "undone, then run the command again with --confirm-untyped"
        );
      }
    }
    const unknown = migrationTotals(report).unknown;
    if (unknown > 0 && !allowUnknown) {
      this.log(
        "ERROR",
        `${unknown} rows of ${this.getName()} keep an unknown or ambiguous type: declare a @WebdaAlias on the ` +
          "model they belong to, or pass --allow-unknown" +
          (this.getRawTables()!.some(({ models }) => models && models.length > 1)
            ? ". The untyped rows of a storage shared by several models stay readable by key: preview the ones a model " +
              "recognizes with --untyped-model"
            : "")
      );
      return 1;
    }
    return 0;
  }

  /**
   * Return if a model is handled by the store
   * @param model - the model to use
   * @returns distance from the managed class -1 means not managed, 0 manage exactly this model, >0 manage an ancestor model
   */
  handleModel(model: ModelClass | Model): number {
    const name = useModelId(model);
    return this._modelsHierarchy[name] ?? -1;
  }

  /**
   * Name of the keyspace a model's objects are stored in
   *
   * Objects are keyed by their serialized primary key alone, so two models in the same keyspace share their keys.
   * By default every model of the store shares one keyspace (one map, folder, collection or table); stores that
   * give each model its own table or collection return its name.
   * @param model - the model
   * @returns the keyspace name
   */
  getKeyspace(model: ModelClass): string {
    void model;
    return this.getName();
  }

  /**
   * Find the unrelated models of this store whose natural keys share a keyspace
   *
   * A model and its subclasses share a keyspace on purpose. Two unrelated models with natural keys (anything but
   * a generated `uuid`) do not see each other: a `Tag` slug equal to a `Post` slug is the same storage key, so
   * creating the second fails.
   * @param models - the models routed to this store, fallback models included
   * @returns the colliding keyspaces
   */
  checkKeys(models: ModelClass[] = this.getModels()): KeyCollision[] {
    const entries: KeyspaceEntry[] = [];
    for (const model of models) {
      const meta = useModelMetadata(model);
      if (!meta || !Array.isArray(meta.PrimaryKey)) continue;
      // The framework keeps its records whatever the keys of the application ones (see `StorageNamespace`), and its
      // models do not collide together
      if (meta.Identifier.startsWith("Webda/")) continue;
      entries.push({
        Identifier: meta.Identifier,
        PrimaryKey: meta.PrimaryKey,
        Ancestors: meta.Ancestors ?? [],
        keyspace: this.getKeyspace(model)
      });
    }
    return findKeyCollisions(entries);
  }

  abstract getRepository<T extends ModelClass>(model: T): Repository<T>;

  /**
   * Aggregation options applied to the repositories of this store
   * @returns the options; undefined values keep the repository defaults
   */
  getAggregationOptions(): Partial<AggregationOptions> {
    return {
      fallback: this.parameters.aggregationFallback,
      maxGroups: this.parameters.maxGroups,
      warn: message => useLog("WARN", message)
    };
  }
}

export { Store };
