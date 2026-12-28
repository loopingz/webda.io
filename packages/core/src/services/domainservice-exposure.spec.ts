import { suite, test } from "@webda/test";
import { MemoryRepository, registerRepository, UuidModel } from "@webda/models";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
import type { UnpackedConfiguration } from "../application/iconfiguration.js";
import type { IOperationContext } from "../contexts/icontext.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { runWithContext } from "../contexts/execution.js";
import { useDynamicService } from "../core/hooks.js";
import { useRouter } from "../rest/hooks.js";
import { callOperation, listOperations } from "../core/operations.js";
import * as WebdaError from "../errors/errors.js";
import {
  checkModelParent,
  checkStaticModelPermission,
  countModelWithPermissions,
  getInstanceRuleBelowStatic,
  getInstanceRuleSkippedBySuper,
  getPropertyRule,
  isModelActionAllowed,
  queryModelWithPermissions
} from "../models/permissions.js";
import { OwnerModel } from "../models/ownermodel.model.js";
import { TestApplication, WebdaApplicationTest } from "../test/index.js";
import { BASE_MODELS, DomainService, type DomainServiceParameters } from "./domainservice.service.js";

/** Everyone may do anything */
class Leaflet extends UuidModel {
  name: string;
  static canAct(_context?: IOperationContext, _action?: string, _object?: any): boolean | string {
    return true;
  }
  async archive() {
    return { archived: true };
  }
  static async rebuild() {
    return { rebuilt: true };
  }
}

/** The instance form refuses the names starting with `closed`, below the static form of its parent */
class Flyer extends Leaflet {
  shelf: string;
  declare lock: { open: () => any };
  canAct(_context: IOperationContext, action: string): boolean | string {
    if (this.name === "failing") throw new Error("Rule failure");
    return this.name?.startsWith("closed") || (this.name === "readable" && action !== "get") ? "closed" : true;
  }
}

/** Child of a flyer */
class Page extends Leaflet {}

/** The static form refuses what the instance one, below, allows */
class Archive extends UuidModel {
  static canAct(): boolean | string {
    return "archived";
  }
}
class OpenArchive extends Archive {
  canAct(): boolean {
    return true;
  }
}

/** The static form hands the objects over to the instance one */
class Delegating extends UuidModel {
  static canAct(context: any, action: string, object?: any) {
    return object === undefined ? action === "rebuild" : super.canAct(context, action, object);
  }
}
class Delegated extends Delegating {
  name: string;
  canAct(): boolean {
    return this.name === "open";
  }
}

/** The static form below the instance one, and both in one class: the static form decides, as it is written */
class Report extends OwnerModel {
  static canAct(): boolean {
    return true;
  }
}
class Both extends UuidModel {
  static canAct(): boolean {
    return true;
  }
  canAct(): boolean {
    return false;
  }
}

/** Its filter states that it decides alone, above the instance form of the subclass */
class Filtered extends Leaflet {
  static getPermissionQuery() {
    return { partial: false, query: "" };
  }
}
class FilteredChild extends Filtered {
  canAct(): boolean | string {
    return this.name === "open" ? true : "closed";
  }
}

/** The static form below an instance one: `super.canAct` is the one of Leaflet, which does not ask Flyer */
class Vault extends Flyer {
  static canAct(context: any, action: string, object?: any) {
    return super.canAct(context, action, object);
  }
}
/** It asks the instance form itself */
class AskingVault extends Flyer {
  static canAct(context: any, action: string, object?: any) {
    return object ? object.canAct(context, action) : true;
  }
}

/** The instance form is written as a property, which is not on the prototype */
class Diary extends Filtered {
  canAct: any = async () => (this.name === "open" ? true : "nobody");
}

// Not an attribute: it is not stored
Object.defineProperty(Flyer.prototype, "lock", { value: { open: () => ({ opened: true }) } });
[Leaflet, Flyer, Page, Report, Filtered, FilteredChild, Vault, Diary].forEach(model => model.registerSerializer());

/**
 * Metadata of a model of this file
 * @param name - the short name
 * @param more - what differs
 * @returns the metadata
 */
const metadata = (name: string, more: any = {}): any => ({
  Identifier: `WebdaDemo/${name}`,
  Plural: `${name}s`,
  Import: "",
  Ancestors: [],
  Subclasses: [],
  Relations: {},
  PrimaryKey: ["uuid"],
  Events: [],
  Schemas: {},
  Actions: {},
  Reflection: {},
  ...more
});

const logger = new MemoryLogger(useWorkerOutput(), "WARN");

/**
 * Warnings logged since the start of this file
 * @param text - what they contain
 * @returns the messages
 */
const warnings = (text: string): string[] =>
  logger
    .getLogs()
    .filter(message => message.log?.level === "WARN")
    .map(message => message.log.args.map(String).join(" "))
    .filter(message => message.includes(text));

/** An application started from its configuration */
abstract class ExposureTest extends WebdaApplicationTest {
  /**
   * The services of the application
   * @returns the services
   */
  abstract services(): Record<string, any>;

  getTestConfiguration(): any {
    return { version: 4, services: this.services() } as Partial<UnpackedConfiguration>;
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    app.addModel("WebdaDemo/Leaflet", Leaflet, metadata("Leaflet"));
    app.addModel("WebdaDemo/Page", Page, metadata("Page"));
    app.addModel("WebdaDemo/Flyer", Flyer, metadata("Flyer"));
    app.addModel("WebdaDemo/Report", Report, metadata("Report", { Abstract: true }));
  }

  /**
   * Whether a model has operations
   * @param name - the short name
   * @returns true when it is exposed
   */
  isServed(name: string): boolean {
    return Object.keys(listOperations()).some(id => id.startsWith(`${name}.`) || id.startsWith(`${name}s.`));
  }
}

@suite
class ExclusionOnlyTest extends ExposureTest {
  services() {
    return { Domain: { type: "Webda/DomainService", models: ["!WebdaDemo/Leaflet"] } };
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    app.addModel("WebdaDemo/Vault", Vault, metadata("Vault"));
    app.addModel("WebdaDemo/Diary", Diary, metadata("Diary"));
  }

  @test
  exclusionsOnly() {
    assert.strictEqual(this.isServed("Leaflet"), false);
    assert.strictEqual(this.isServed("Page"), true);
    const parameters = useDynamicService<DomainService>("Domain").getParameters() as DomainServiceParameters;
    assert.deepStrictEqual(parameters.models, ["!WebdaDemo/Leaflet"]);
    assert.strictEqual(parameters.isExplicitlyIncluded("WebdaDemo/Page"), false);
    // A new configuration replaces the list
    parameters.load({ models: ["WebdaDemo/Leaflet"] });
    assert.strictEqual(parameters.isIncluded("WebdaDemo/Leaflet"), true);
    assert.strictEqual(parameters.isIncluded("WebdaDemo/Page"), false);
  }

  @test
  abstractModelIsNotCreated() {
    const operations = Object.keys(listOperations()).filter(id => id.startsWith("Report"));
    assert.deepStrictEqual(operations.sort(), [
      "Report.Delete",
      "Report.Get",
      "Report.Patch",
      "Report.Update",
      "Reports.Query"
    ]);
  }

  @test
  instanceRuleWarning() {
    const [message, ...others] = warnings("WebdaDemo/Flyer: the instance canAct");
    assert.match(
      message,
      /of Flyer is under the static canAct of Leaflet.*static canAct\(context, action, object\) in Fl/
    );
    assert.deepStrictEqual(others, []);
    assert.deepStrictEqual(warnings("WebdaDemo/Page: the instance"), []);
    assert.deepStrictEqual(warnings("WebdaDemo/Report: the instance"), []);
    assert.strictEqual(warnings("WebdaDemo/Diary: the instance canAct of Diary seems to be a property").length, 1);
    assert.strictEqual(
      warnings("WebdaDemo/Vault: super.canAct in the static canAct of Vault is the one of Leaflet").length,
      1
    );
  }
}

@suite
class SeveralDomainsTest extends ExposureTest {
  services() {
    return {
      // Resolved before the service that excludes the page
      First: { type: "Webda/DomainService", models: ["*", "!WebdaDemo/Leaflet", "!WebdaDemo/Flyer"] },
      NotADomain: { type: "WebdaTest/FakeService", models: ["!WebdaDemo/Report"] },
      Second: { type: "DomainService", models: ["*", "!WebdaDemo/Page", "WebdaDemo/Flyer"] }
    };
  }

  @test
  exclusionHoldsForTheOthers() {
    assert.strictEqual(this.isServed("Leaflet"), false);
    assert.strictEqual(this.isServed("Page"), false);
    assert.strictEqual(this.isServed("Report"), true);
    // Listed by name
    assert.strictEqual(this.isServed("Flyer"), true);
    assert.strictEqual(listOperations()["Flyer.Get"] !== undefined, true);
    assert.strictEqual(warnings("WebdaDemo/Page is not exposed by First: Second excludes it").length, 1);
    assert.strictEqual(warnings("WebdaDemo/Leaflet is not exposed by Second: First excludes it").length, 1);
    assert.strictEqual(warnings("WebdaDemo/Flyer is not exposed").length, 0);
    // Said once, however many times it is asked
    assert.strictEqual(useDynamicService<DomainService>("Second").isExposable(Leaflet, "WebdaDemo/Leaflet"), false);
    assert.strictEqual(warnings("WebdaDemo/Leaflet is not exposed by Second").length, 1);
  }
}

/** A domain service bound to one transport, as GraphQLService: its exclusions choose what it shows */
class OwnExclusions extends DomainService {
  static ownExclusions = true;
}

/** The exclusions of a service bound to one transport do not hold for the others, in both start orders */
abstract class OwnExclusionsTest extends ExposureTest {
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    app.addModda("WebdaTest/OwnExclusions", OwnExclusions);
  }

  @test
  exclusionsHaveADirection() {
    const isExposable = (name: string, model: any) =>
      useDynamicService<DomainService>(name).isExposable(model, `WebdaDemo/${model.name}`);
    // Excluded by the transport only
    assert.strictEqual(this.isServed("Leaflet"), true);
    assert.strictEqual(isExposable("Domain", Leaflet), true);
    assert.strictEqual(isExposable("OtherTransport", Leaflet), true);
    assert.deepStrictEqual(warnings("WebdaDemo/Leaflet is not exposed by Domain"), []);
    // Excluded by the DomainService
    assert.strictEqual(this.isServed("Page"), false);
    assert.strictEqual(isExposable("OtherTransport", Page), false);
    // ...but listed by the transport
    assert.strictEqual(this.isServed("Flyer"), true);
  }
}

const DOMAIN = { type: "Webda/DomainService", models: ["!WebdaDemo/Page", "!WebdaDemo/Flyer"] };
const TRANSPORT = { type: "WebdaTest/OwnExclusions", models: ["*", "!WebdaDemo/Leaflet", "WebdaDemo/Flyer"] };
const OTHER_TRANSPORT = { type: "WebdaTest/OwnExclusions" };

@suite
class DomainFirstTest extends OwnExclusionsTest {
  services() {
    return { Domain: DOMAIN, Transport: TRANSPORT, OtherTransport: OTHER_TRANSPORT };
  }
}

@suite
class TransportFirstTest extends OwnExclusionsTest {
  services() {
    return { OtherTransport: OTHER_TRANSPORT, Transport: TRANSPORT, Domain: DOMAIN };
  }
}

/** An application without namespace */
class DefaultNamespaceApplication extends TestApplication {
  getNamespace() {
    return "Webda";
  }
}

@suite
class BaseModelsTest extends ExposureTest {
  services() {
    return { Domain: { type: "Webda/DomainService", models: ["*", "Webda/AuditEntry"] } };
  }

  getApplication() {
    return new DefaultNamespaceApplication(this.getTestConfiguration(), useWorkerOutput());
  }

  @test
  baseModelsNeedTheirName() {
    const models = Object.keys(useDynamicService<DomainService>("Domain").app.getModels());
    const present = BASE_MODELS.filter(id => models.includes(id));
    assert.ok(present.length > 5, present.join());
    const served = present.filter(id => listOperations()[`${id.split("/").pop()}.Get`]);
    assert.deepStrictEqual(served, ["Webda/AuditEntry"]);
    // The list is exact: their subclasses are the models of the applications
    assert.ok(listOperations()["User.Get"]);
  }
}

@suite
class ModelNamesTest extends ExposureTest {
  services() {
    return {
      Domain: {
        type: "Webda/DomainService",
        models: ["*", "Zine", "Webda/Booklet", "Webda/Page", "!Flyer", "!Leaflets", "!Webda/Leaflet", "!WebdaDemo/Zine"]
      },
      Other: { type: "Webda/DomainService" },
      Rest: { type: "Webda/RESTOperationsTransport" }
    };
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    for (const [name, model] of Object.entries({
      Zine: class Zine extends Leaflet {},
      Booklet: class Booklet extends Leaflet {},
      Poster: class Poster extends Leaflet {},
      Leaflet: class WebdaLeaflet extends Leaflet {},
      Page: class WebdaPage extends Leaflet {}
    })) {
      app.addModel(`Webda/${name}`, model, metadata(name, { Identifier: `Webda/${name}` }));
    }
  }

  @test
  modelsOfTheFrameworkAreServedByName() {
    assert.deepStrictEqual(
      ["Zine", "Booklet", "Poster", "Page", "Leaflet"].filter(name => this.isServed(name)),
      ["Zine", "Booklet", "Page", "Leaflet"]
    );
    assert.strictEqual(listOperations()["Page.Get"].context.model, Page, "the one of the application");
    const routes = Object.keys(useRouter().getRoutes());
    assert.ok(
      routes.some(route => route.startsWith("/zines")),
      routes.join()
    );
    assert.ok(!routes.some(route => route.startsWith("/posters")));
  }

  @test
  aNameWithoutNamespaceIsTheOneOfTheApplicationFirst() {
    // Another service does not serve it either
    assert.strictEqual(this.isServed("Flyer"), false);
    const parameters = useDynamicService<DomainService>("Domain").getParameters() as DomainServiceParameters;
    assert.strictEqual(parameters.isExplicitlyIncluded("Webda/Zine"), true);
    parameters.load({ models: ["Page"] });
    assert.strictEqual(parameters.isIncluded("WebdaDemo/Page"), true);
    assert.strictEqual(parameters.isIncluded("Webda/Page"), false);
  }

  @test
  aNameWithoutEffectIsReported() {
    assert.deepStrictEqual(warnings("in the models of Domain"), [
      "[Domain] 'Webda/Page' in the models of Domain is replaced by WebdaDemo/Page in this application, it exposes nothing: name WebdaDemo/Page instead",
      "[Domain] '!Leaflets' in the models of Domain matches no model, it excludes nothing",
      "[Domain] '!Webda/Leaflet' in the models of Domain is replaced by WebdaDemo/Leaflet in this application, it excludes nothing: name WebdaDemo/Leaflet instead",
      "[Domain] '!WebdaDemo/Zine' in the models of Domain matches no model, it excludes nothing. Did you mean Webda/Zine?"
    ]);
  }
}

@suite
class InstanceRuleTest extends ExposureTest {
  services() {
    return { Domain: { type: "Webda/DomainService" } };
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    app.addModel("WebdaDemo/Flyer", Flyer, {
      ...metadata("Flyer", { Actions: { archive: {}, rebuild: { global: true } }, ActionsAccess: true }),
      Relations: { behaviors: [{ attribute: "lock", behavior: "WebdaDemo/Lock" }] }
    });
    app.getBehaviors()["WebdaDemo/Lock"] = {
      metadata: { Identifier: "WebdaDemo/Lock", Import: "", Actions: { open: {} }, ActionsAccess: true } as any
    };
    app.addModel(
      "WebdaDemo/Page",
      Page,
      metadata("Page", { Relations: { parent: { attribute: "flyer", model: "WebdaDemo/Flyer" } } })
    );
  }

  /**
   * Call an operation as anybody
   * @param id - the operation
   * @param uuid - the object
   * @param input - the body
   * @returns the output
   */
  async call(id: string, uuid?: string, input?: any): Promise<any> {
    const context = new OperationContext();
    await context.init();
    context.setParameters(uuid ? { uuid } : {});
    context.getInput = async () => input ?? (uuid ? { uuid } : {});
    await callOperation(context, id);
    return context.getOutput();
  }

  /**
   * Store one object of each name
   * @param model - the model
   * @param names - the names, also the keys
   */
  async store(model: any, ...names: string[]) {
    registerRepository(model, new MemoryRepository(model, ["uuid"]));
    for (const name of names) await model.create({ uuid: name, name });
  }

  @test
  async everyOperation() {
    await this.store(Flyer, "open", "closed", "readable", "failing");
    for (const [id, body] of [
      ["Flyer.Get", undefined],
      ["Flyer.Update", { name: "x" }],
      ["Flyer.Patch", { name: "x" }],
      ["Flyer.Delete", undefined],
      ["Flyer.Archive", undefined],
      ["Flyer.Lock.Open", undefined]
    ] as const) {
      for (const name of ["closed", "failing"]) {
        await assert.rejects(() => this.call(id, name, body), WebdaError.NotFound, `${id} ${name}`);
      }
      if (id !== "Flyer.Get") {
        await assert.rejects(() => this.call(id, "readable", body), WebdaError.Forbidden, id);
      }
    }
    await assert.rejects(() => this.call("Flyer.Create", undefined, { name: "closed too" }), WebdaError.Forbidden);
    // What both allow
    assert.match(await this.call("Flyer.Get", "open"), /open/);
    assert.match(await this.call("Flyer.Get", "readable"), /readable/);
    await this.call("Flyer.Archive", "open");
    await this.call("Flyer.Lock.Open", "open");
    await this.call("Flyer.Create", undefined, { name: "new" });
    // No object to ask: the static form alone
    await this.call("Flyer.Rebuild");
    await this.call("Flyer.Delete", "open");
  }

  @test
  async queriesAndRelations() {
    await this.store(Flyer, "open", "closed", "readable");
    const context = new OperationContext();
    await context.init();
    await runWithContext(context, async () => {
      const names = (await queryModelWithPermissions(Flyer, "", context)).results.map((f: any) => f.name);
      assert.deepStrictEqual(names.sort(), ["open", "readable"]);
      await checkModelParent(Page, "open", context);
      await assert.rejects(() => checkModelParent(Page, "closed", context), WebdaError.NotFound);
      // Reached through the parent class, whose static form is open
      const closed = Object.assign(new Flyer(), { name: "closed" });
      assert.strictEqual(await isModelActionAllowed(closed, context, "get", Leaflet), false);
      // A row that is not an object of a class has no rule to ask
      assert.strictEqual(await isModelActionAllowed({ name: "open" }, context, "get", Flyer), false);
    });
  }

  @test
  async ruleWrittenAsAProperty() {
    await this.store(Diary, "open", "closed");
    const context = new OperationContext();
    await context.init();
    const closed = Object.assign(new Diary(), { name: "closed" });
    assert.strictEqual(await isModelActionAllowed(closed, context, "get"), false);
    assert.strictEqual(await isModelActionAllowed(closed, context, "get", Leaflet), false);
    assert.strictEqual(await isModelActionAllowed(Object.assign(new Diary(), { name: "open" }), context, "get"), true);
    // An attribute with this name is not a rule
    assert.strictEqual(await isModelActionAllowed(Object.assign(new Page(), { canAct: "no" }), context, "get"), true);
    // The filter of Filtered does not cover it: no total
    const { results, total } = await queryModelWithPermissions(Diary, "", context, { count: true });
    assert.deepStrictEqual([results.map((r: any) => r.name), total], [["open"], undefined]);

    class Assigned extends Leaflet {
      constructor() {
        super();
        (this as any).canAct = () => "no";
      }
    }
    class Child extends Diary {}
    class Static extends Leaflet {
      static canAct = () => true;
    }
    class Reader extends Leaflet {
      read(other: any) {
        return this.canActed === other.canAct || other.canAct == true;
      }
      canActed: boolean;
    }
    assert.strictEqual(getPropertyRule(Assigned), Assigned);
    assert.strictEqual(getPropertyRule(Child), Diary);
    for (const model of [Static, Reader, Flyer, Both, Vault, undefined]) {
      assert.strictEqual(getPropertyRule(model), undefined, model?.name);
    }
  }

  @test
  ruleSkippedBySuper() {
    assert.deepStrictEqual(getInstanceRuleSkippedBySuper(Vault), { static: Vault, super: Leaflet, instance: Flyer });
    // It does not call super, calls the base one, or has no instance form in between
    class NoRule extends Page {
      static canAct() {
        return super.canAct();
      }
    }
    for (const model of [AskingVault, Delegating, Report, Flyer, NoRule, UuidModel, undefined]) {
      assert.strictEqual(getInstanceRuleSkippedBySuper(model), undefined);
    }
  }

  @test
  async totals() {
    // No total: the rows the instance form refuses would be counted
    await this.store(FilteredChild, "open", "closed");
    await this.store(Filtered, "open", "closed");
    const context = new OperationContext();
    await context.init();
    const { results, total } = await queryModelWithPermissions(FilteredChild, "", context, { count: true });
    assert.deepStrictEqual([results.map((r: any) => r.name), total], [["open"], undefined]);
    assert.strictEqual(await countModelWithPermissions(FilteredChild, "", context), undefined);
    assert.strictEqual((await countModelWithPermissions(Filtered, "", context))?.value, 2);
  }

  @test
  async onlyCloses() {
    const context = new OperationContext();
    await context.init();
    const allowed = (object: any) => isModelActionAllowed(object, context, "get");
    assert.strictEqual(await allowed(new OpenArchive()), false);
    assert.strictEqual(await allowed(Object.assign(new Delegated(), { name: "open" })), true);
    assert.strictEqual(await allowed(Object.assign(new Delegated(), { name: "closed" })), false);
    await checkStaticModelPermission(Delegated, context, "rebuild");
    await assert.rejects(() => checkStaticModelPermission(Delegated, context, "other"), WebdaError.Forbidden);
    // The static form is not above the instance one
    assert.strictEqual(await allowed(new Report()), true);
    assert.strictEqual(await allowed(new Both()), true);
    assert.deepStrictEqual(getInstanceRuleBelowStatic(Flyer), { static: Leaflet, instance: Flyer });
    for (const model of [Report, Both, Leaflet, Page, OwnerModel, UuidModel, { canAct: () => true }, undefined]) {
      assert.strictEqual(getInstanceRuleBelowStatic(model), undefined);
    }
  }
}

export { BaseModelsTest, DomainFirstTest, TransportFirstTest, ExclusionOnlyTest, InstanceRuleTest, SeveralDomainsTest };
