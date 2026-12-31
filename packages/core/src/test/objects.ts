import { AuditEntry } from "../services/audit.model.js";
import { Query } from "@webda/ql";
import { OwnerModel } from "../models/ownermodel.model.js";
import { Store, StoreFindResult, StoreParameters } from "../stores/store.js";
import { Service } from "../services/service.js";
import { LegacyIdentFixture } from "./legacyident.fixture.model.js";
import { UnpackedApplication } from "../application/unpackedapplication.js";
import {
  CachedModule,
  Configuration,
  SectionEnum,
  UnpackedConfiguration,
  WebdaModule
} from "../application/iconfiguration.js";
import { registerParametersDefaultsByName } from "../application/parameters.js";
import { WorkerOutput } from "@webda/workout";
import { execSync } from "node:child_process";
import path from "node:path";
import { FileUtils } from "@webda/utils";
import { ModelEvents, PrimaryKey, ModelClass, Repository, MemoryRepository } from "@webda/models";
import { ServiceParameters } from "../services/serviceparameters.js";
import { IOperationContext } from "../contexts/icontext.js";

export type TaskEvents<T> = ModelEvents<T> & {
  Done: { task: T };
  Started: { task: T };
  Errored: { task: T };
};

type RESTConfiguration<Methods extends "PUT" | "GET" | "POST" | "DELETE", Route extends string> = {
  rest: {
    methods: Methods[];
    path: Route;
  };
};

type GraphQLConfiguration<Name extends string = any> = {
  graphql: {
    operations: {
      [key in Name]: {
        query: string;
        variables: Record<string, any>;
      };
    };
  };
};

/**
 * An additional test model
 * @class
 * @WebdaIgnore
 */
export class Task extends OwnerModel {
  declare Events: TaskEvents<this>;

  /** @readOnly */
  _autoListener: number;

  side: string;

  /** @readOnly */
  _gotContext: boolean;

  /** Test action that is always allowed */
  actionable() {}

  /** Test action that is never allowed */
  impossible() {}

  /**
   * Check permissions based on action name for testing
   * @param context - the execution context
   * @param actionArg - the action argument
   * @returns the result
   */
  async canAct(context: IOperationContext, actionArg: string): Promise<boolean | string> {
    const action: string = actionArg;
    if (action === "actionable") {
      return true;
    }
    if ("impossible" === action) {
      return "Action impossible is not allowed";
    }
    return super.canAct(context, actionArg);
  }

  /** Test hook: set listener flag on save */
  async _onSave() {
    this._autoListener = 1;
  }

  /** Test hook: set listener flag after save */
  async _onSaved() {
    this._autoListener = 2;
  }
}

/**
 * VoidStore is a store that does not implement any method
 *
 * It does add some route to simulates errors
 * @WebdaIgnore
 */
export class VoidStore extends Store<StoreParameters & { brokenConstructor?: boolean; brokenInit?: boolean }> {
  /**
   * Not implemented
   * @param _query - the query to execute
   */
  find(_query: Query): Promise<StoreFindResult<any>> {
    throw new Error("Method not implemented.");
  }
  /**
   * Not implemented
   * @param _uid - the unique identifier
   */
  _exists(_uid: PrimaryKey<any>): Promise<boolean> {
    throw new Error("Method not implemented.");
  }
  /**
   * Not implemented
   * @param _list - the list
   */
  getAll(_list?: PrimaryKey<any>[]): Promise<any[]> {
    throw new Error("Method not implemented.");
  }
  /**
   * Create default store configuration
   * @param params - the service parameters
   * @returns the result
   */
  static createConfiguration(params: any): any {
    return new StoreParameters().load(params);
  }
  /**
   * Return parameters unchanged
   * @param params - the service parameters
   * @returns the result
   */
  static filterParameters(params: any): any {
    return params;
  }
  /**
   * Not implemented
   * @param _object - the target object
   * @param _uid - the unique identifier
   * @param _itemWriteCondition - the write condition value
   * @param _itemWriteConditionField - the write condition field
   */
  protected _patch(
    _object: any,
    _uid: string,
    _itemWriteCondition?: any,
    _itemWriteConditionField?: string
  ): Promise<any> {
    throw new Error("Method not implemented.");
  }
  /**
   * Not implemented
   * @param _uuid - the unique identifier
   * @param _attribute - the attribute name
   * @param _itemWriteCondition - the write condition value
   * @param _itemWriteConditionField - the write condition field
   */
  protected _removeAttribute(
    _uuid: PrimaryKey<any>,
    _attribute: string,
    _itemWriteCondition?: any,
    _itemWriteConditionField?: string
  ): Promise<void> {
    throw new Error("Method not implemented.");
  }
  /**
   * Not implemented
   * @param _uid - the unique identifier
   * @param _params - the service parameters
   * @param _updateDate - the update date
   */
  protected _incrementAttributes(
    _uid: PrimaryKey<any>,
    _params: { property: string; value: number }[],
    _updateDate: Date
  ): Promise<any> {
    throw new Error("Method not implemented.");
  }
  /**
   * Not implemented
   * @param _uid - the unique identifier
   * @param _prop - the property name
   * @param _item - the item
   * @param _index - the index
   * @param _itemWriteCondition - the write condition value
   * @param _itemWriteConditionField - the write condition field
   * @param _updateDate - the update date
   */
  protected _upsertItemToCollection(
    _uid: PrimaryKey<any>,
    _prop: string,
    _item: any,
    _index: number,
    _itemWriteCondition: any,
    _itemWriteConditionField: string,
    _updateDate: Date
  ): Promise<any> {
    throw new Error("Method not implemented.");
  }
  /**
   * Not implemented
   * @param _uid - the unique identifier
   * @param _prop - the property name
   * @param _index - the index
   * @param _itemWriteCondition - the write condition value
   * @param _itemWriteConditionField - the write condition field
   * @param _updateDate - the update date
   */
  protected _deleteItemFromCollection(
    _uid: PrimaryKey<any>,
    _prop: string,
    _index: number,
    _itemWriteCondition: any,
    _itemWriteConditionField: string,
    _updateDate: Date
  ): Promise<any> {
    throw new Error("Method not implemented.");
  }
  /** Create a new VoidStore
   * @param name - the service name
   * @param params - the service parameters
   */
  constructor(name: string, params: any) {
    super(name, params);
    if (this.parameters.brokenConstructor) throw Error();
  }

  /**
   * Register test routes for simulating errors and templates.
   *
   * @returns this for chaining
   */
  async init(): Promise<this> {
    await super.init();
    if (this.parameters.brokenInit) throw Error();
    this.addRoute("/broken/{type}", ["GET"], this._brokenRoute);
    this.addRoute("/", ["GET", "POST"], this._default);
    this.addRoute("/urltemplate/{+id}", ["GET"], this._template);
    this.addRoute("/urltemplate/callback{?code}", ["GET"], this._query);
    return this;
  }

  /** No-op template route handler */
  _template() {}

  /**
   * No-op default route handler
   * @param _ctx - the operation context
   */
  _default(_ctx: any) {}

  /**
   * No-op query route handler
   * @param _ctx - the operation context
   */
  _query(_ctx: any) {}

  /**
   * Route handler that throws errors based on the type parameter
   * @param ctx - the operation context
   */
  _brokenRoute(ctx: any) {
    if (ctx.getParameters().type === "401") {
      throw 401;
    } else if (ctx.getParameters().type === "Error") {
      throw new Error();
    }
  }

  /**
   * Always returns true
   * @param _uid - the unique identifier
   * @returns the result
   */
  exists(_uid: any) {
    return Promise.resolve(true);
  }

  /**
   * Always returns empty results
   * @param _request - the search request
   * @param _offset - the offset
   * @param _limit - the maximum count
   * @returns the result
   */
  _find(_request: any, _offset?: any, _limit?: any) {
    return Promise.resolve([]);
  }

  /**
   * Return the object as-is without persisting
   * @param _uid - the unique identifier
   * @param object - the target object
   * @returns the result
   */
  async _create(_uid: PrimaryKey<any>, object: any) {
    return object;
  }

  /**
   * No-op delete
   * @param _uid - the unique identifier
   * @returns the result
   */
  _delete(_uid: any) {
    return Promise.resolve();
  }

  /**
   * Return the object as-is without persisting
   * @param _uid - the unique identifier
   * @param object - the target object
   * @returns the result
   */
  _update(_uid: any, object: any) {
    return Promise.resolve(object);
  }

  /**
   * Return an empty object
   * @param _uid - the unique identifier
   * @returns the result
   */
  async _get(_uid: any) {
    return {};
  }

  /**
   * Get an in-memory repository for the model
   * @param model - the model to use
   * @returns the result
   */
  getRepository<T extends ModelClass>(model: T): Repository<T> {
    return new MemoryRepository(model, ["id"]);
  }
}

/**
 * FakeService is a service that does not implement any method
 * @WebdaIgnore
 */
export class FakeService extends Service {
  /**
   * Create the default configuration
   * @param params - the service parameters
   * @returns the result
   */
  static createConfiguration(params: any): any {
    return new ServiceParameters().load(params);
  }
  /**
   * Return parameters unchanged
   * @param params - the service parameters
   * @returns the result
   */
  static filterParameters(params: any): any {
    return params;
  }
}

/**
 * @class
 * @WebdaIgnore
 */
export class TestIdent extends LegacyIdentFixture {
  /**
   * Define test actions for this ident model
   * @returns the result
   */
  static getActions() {
    return <any>{
      plop: {},
      index: {
        global: true,
        methods: ["GET"]
      },
      yop: {
        methods: ["GET", "POST"]
      }
    };
  }

  /**
   * Test action returning a string
   * @returns the result
   */
  yop() {
    return "youpi";
  }

  /**
   * Always allow actions
   * @param _context - the operation context
   * @param _action - the action to check
   * @returns the result
   */
  async canAct(_context: IOperationContext, _action: string): Promise<boolean> {
    return true;
  }

  /**
   * Global index action
   * @param ctx - the operation context
   */
  static index(ctx: any) {
    ctx.write("indexer");
  }

  /**
   * Test action writing to context
   * @param ctx - the operation context
   * @returns the result
   */
  plop(ctx: any) {
    ctx.write({ _plop: true });
    return Promise.resolve();
  }
}

/**
 * Give the defaults of the schemas of a module to the parameters classes it names, whichever copy a test loads
 * @param module - the module
 */
function registerModuleDefaults(module?: Partial<CachedModule>): void {
  for (const entry of [...Object.values<any>(module?.moddas ?? {}), ...Object.values<any>(module?.beans ?? {})]) {
    const name = entry.Configuration?.split(":")[1];
    // The base class is shared by every service without parameters of its own
    if (name && name !== "ServiceParameters" && entry.Schema) registerParametersDefaultsByName(name, entry.Schema);
  }
}

/**
 * Give the parameters classes of a package the defaults of their schema, for a test that builds them without an
 * application (`new MyParameters().load({})`)
 * @param moduleFolder - the folder of the package, with its `webda.module.json`
 */
export function useSchemaDefaults(moduleFolder: string = process.cwd()): void {
  registerModuleDefaults(FileUtils.load(path.join(moduleFolder, "webda.module.json")));
}

/**
 * TestApplication ensure we load the typescript sources instead of compiled version
 *
 * Test use ts-node so to share same prototypes we need to load from the sources
 */
export class TestApplication extends UnpackedApplication {
  /** Create a new TestApplication
   * @param file - file path or partial configuration
   * @param logger - the logger instance
   */
  constructor(file?: string | Partial<UnpackedConfiguration>, logger?: WorkerOutput) {
    super(file || "./", logger);
  }

  /**
   * Keep the auto-created Registry in memory only: tests run in parallel and must
   * not share a `.registry` file. A test that configures the Registry keeps its own
   * settings, persistence included.
   *
   * @override
   * @param configuration - the configuration
   */
  ensureDefaultConfiguration(configuration: Configuration) {
    const autoRegistry = configuration.services?.["Registry"] === undefined;
    super.ensureDefaultConfiguration(configuration);
    if (autoRegistry && configuration.services?.["Registry"]) {
      delete configuration.services["Registry"].persistence;
    }
  }
  /**
   * Force the namespace to WebdaDemo
   * @returns the result
   */
  getNamespace() {
    return "WebdaDemo";
  }
  /**
   * Set the status of the compilation
   *
   * @param compile true will avoid trigger new compilation
   */
  preventCompilation(compile: boolean) {
    this.compiled = compile;
  }
  /**
   * Flag if application has been compiled already
   */
  protected compiled: boolean = false;
  /**
   * Compile the application
   */
  compile() {
    if (this.compiled) {
      return;
    }
    // exec typescript
    this.log("DEBUG", "Compiling application");
    try {
      execSync(`tsc -p ${this.applicationPath}`);
    } catch (err: any) {
      ((err?.stdout?.toString() ?? "") + (err?.stderr?.toString() ?? ""))
        .split("\n")
        .filter((l: string) => l !== "")
        .forEach((l: string) => {
          this.log("ERROR", "tsc:", l);
        });
    }
    this.compiled = true;
  }

  /**
   * Only allow local module and packages/ modules, not sample-apps
   * @param filename - the filename
   * @returns true if the condition is met
   */
  filterModule(filename: string): boolean {
    filename = filename.replace(/\\/g, "/");
    return !filename.includes("/sample-app") && !filename.includes("/sample-apps/");
  }

  /**
   * Give the defaults of the schemas by class name too: a module names the compiled classes, and a test builds the
   * parameters of the sources (`new MyParameters().load({})`)
   * @override
   * @param module - the module
   * @param parent - the folder of the module
   */
  async loadModule(module: WebdaModule, parent: string = this.applicationPath) {
    await super.loadModule(module, parent);
    registerModuleDefaults(module);
  }

  /**
   * Load a webda.module.json file
   * Resolve the linked file to current application
   *
   * @param moduleFile to load
   * @returns the result
   */
  loadWebdaModule(moduleFile: string): WebdaModule {
    // Test are using ts-node so local source should be loaded from .ts with ts-node aswell
    // Only matches the mocked cwd of the framework own tests (vitest.chdir.mts), which ends with a separator
    if (process.cwd() === path.dirname(moduleFile) + path.sep) {
      const module = FileUtils.load(moduleFile);
      Object.values(SectionEnum).forEach(section => {
        for (const key in module[section]) {
          module[section][key].Import = path.join(
            path.relative(this.getPath(), path.dirname(moduleFile)),
            module[section][key].Import.replace(/^lib\//, "src/").replace(":", ".ts:")
          );
          if (module[section][key].Configuration) {
            module[section][key].Configuration = path.join(
              path.relative(this.getPath(), path.dirname(moduleFile)),
              module[section][key].Configuration.replace(/^lib\//, "src/").replace(":", ".ts:")
            );
          }
        }
      });
      return module;
    }
    return super.loadWebdaModule(moduleFile);
  }
}

/**
 * The audit entries that are stored, in the order they were recorded
 * @returns the entries
 */
export async function auditEntries(): Promise<AuditEntry[]> {
  const entries: AuditEntry[] = [];
  for await (const entry of AuditEntry.iterate("")) {
    entries.push(entry as AuditEntry);
  }
  return entries.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
}

/**
 * Delete the audit entries that are stored: the tests of a suite share their store
 */
export async function clearAuditEntries(): Promise<void> {
  for (const entry of await auditEntries()) {
    await AuditEntry.getRepository().delete(entry.getPrimaryKey());
  }
}
