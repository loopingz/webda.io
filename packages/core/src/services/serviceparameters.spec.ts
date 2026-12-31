import { suite, test } from "@webda/test";
import { installConfigurationFactories } from "../application/application.js";
import { FileSize } from "@webda/utils";
import {
  DEFAULT_TEMPLATE_KEYWORD,
  extractSchemaDefaults,
  Parameters,
  registerParametersDefaults,
  registerParametersDefaultsByName,
  resolveTemplatedDefault
} from "../application/parameters.js";
import { ServiceParameters } from "./serviceparameters.js";
import { HttpServerParameters } from "./httpserver.service.js";
import * as assert from "assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { useWorkerOutput } from "@webda/workout";
import { useSchemaDefaults } from "../test/objects.js";

class TestParameters extends ServiceParameters {
  permissions: string[] = [];
  random: boolean = false;
  value: number = 0;
}

class DefaultedParameters extends ServiceParameters {
  keepAlive?: number;
  ttl?: number;
  region?: string;
  expose?: string[];
  initialized: number = 5;
  explicit?: boolean;

  load(params: any = {}): this {
    // Only the configuration is visible before super.load()
    this.explicit = params.keepAlive !== undefined;
    super.load(params);
    // Literal defaults are there for the computed ones
    this.ttl ??= this.keepAlive * 2;
    return this;
  }
}

@suite
class ServiceParametersTest {
  @test
  literalDefaults() {
    const defaults = { keepAlive: 30000, region: "us-east-1", expose: ["*"], initialized: 10 };
    const params = new DefaultedParameters().setDefaults(defaults).load({ type: "Test" });
    assert.strictEqual(params.keepAlive, 30000);
    assert.strictEqual(params.region, "us-east-1");
    assert.strictEqual(params.ttl, 60000);
    assert.strictEqual(params.explicit, false);
    // A field initializer wins over a default
    assert.strictEqual(params.initialized, 5);
    // Object and array defaults are copied
    assert.deepStrictEqual(params.expose, ["*"]);
    assert.notStrictEqual(params.expose, defaults.expose);
    params.expose.push("other");
    assert.deepStrictEqual(new DefaultedParameters().setDefaults(defaults).load({}).expose, ["*"]);
    // The defaults are not parameters
    assert.ok(!JSON.stringify(params).includes("defaults"));
    assert.ok(!Object.keys(params).includes("defaults"));

    // Configured values are kept, falsy ones included
    const configured = new DefaultedParameters()
      .setDefaults({ ...defaults, nullable: "x" })
      .load({ keepAlive: 0, region: "", expose: [], nullable: null });
    assert.strictEqual(configured.keepAlive, 0);
    assert.strictEqual(configured.region, "");
    assert.deepStrictEqual(configured.expose, []);
    assert.strictEqual((configured as any).nullable, null);
    assert.strictEqual(configured.ttl, 0);
    assert.strictEqual(configured.explicit, true);

    // Without defaults nothing changes
    const bare = new DefaultedParameters().load({});
    assert.strictEqual(bare.keepAlive, undefined);
    assert.strictEqual(new DefaultedParameters().setDefaults(undefined).load({}).region, undefined);

    // A later load keeps what is set and fills what was removed
    params.update({ region: "eu-west-1" }, { region: true });
    assert.strictEqual(params.region, "eu-west-1");
    assert.strictEqual(params.keepAlive, 30000);
  }

  @test
  templatedDefaults() {
    // Arithmetic, precedence, parentheses, unary, modulo and integer coercion
    assert.strictEqual(resolveTemplatedDefault("2*${keepAlive}", "number", { keepAlive: 30000 }), 60000);
    assert.strictEqual(resolveTemplatedDefault("1 + 2 * ${x}", "number", { x: 10 }), 21);
    assert.strictEqual(resolveTemplatedDefault("${x} - 3", "number", { x: 10 }), 7);
    assert.strictEqual(resolveTemplatedDefault("(1 + 2) * ${x}", "number", { x: 10 }), 30);
    assert.strictEqual(resolveTemplatedDefault("(${x} + 1) / 2", "integer", { x: 4 }), 2);
    assert.strictEqual(resolveTemplatedDefault("(${x} + 1) / 2", "number", { x: 4 }), 2.5);
    assert.strictEqual(resolveTemplatedDefault("-${x} + 10", "number", { x: 3 }), 7);
    assert.strictEqual(resolveTemplatedDefault("+${x} % 4", "integer", { x: 11 }), 3);
    assert.strictEqual(resolveTemplatedDefault("2 * ${nested.val}", "number", { nested: { val: 7 } }), 14);
    // Division by zero, non-finite, or non-numeric operand stays undefined
    assert.strictEqual(resolveTemplatedDefault("${x} / 0", "number", { x: 10 }), undefined);
    assert.strictEqual(resolveTemplatedDefault("2 * ${x}", "number", { x: Number.POSITIVE_INFINITY }), undefined);
    assert.strictEqual(resolveTemplatedDefault("2 * ${x}", "number", { x: { valueOf: () => Number.NaN } }), undefined);
    assert.strictEqual(resolveTemplatedDefault("2 * ${x}", "number", { x: "30" }), undefined);
    assert.strictEqual(resolveTemplatedDefault("2 * ${missing}", "number", {}), undefined);
    assert.strictEqual(resolveTemplatedDefault("2 * ${x}", "number", { x: undefined }), undefined);
    assert.strictEqual(resolveTemplatedDefault("-${missing}", "number", {}), undefined);
    assert.strictEqual(resolveTemplatedDefault("(${missing})", "number", {}), undefined);
    assert.strictEqual(resolveTemplatedDefault("2 * ${unterminated", "number", { unterminated: 1 }), undefined);
    // String interpolation and unresolved external variables
    assert.strictEqual(resolveTemplatedDefault("./${url}", "string", { url: "resources" }), "./resources");
    assert.strictEqual(
      resolveTemplatedDefault("http://broker/${namespace}/${broker}", "string", {
        namespace: "default",
        broker: "events"
      }),
      "http://broker/default/events"
    );
    assert.strictEqual(resolveTemplatedDefault("dist/${package.version}.zip", "string", {}), undefined);
    // Bare placeholder coercion for boolean, integer, number, array, object, string, untyped
    assert.strictEqual(resolveTemplatedDefault("${flag}", "boolean", { flag: true }), true);
    assert.strictEqual(resolveTemplatedDefault("${count}", "integer", { count: 3.9 }), 3);
    assert.strictEqual(resolveTemplatedDefault("${count}", "integer", { count: "4.7" }), 4);
    assert.strictEqual(resolveTemplatedDefault("${count}", "integer", { count: "" }), undefined);
    assert.strictEqual(resolveTemplatedDefault("${count}", "integer", { count: "abc" }), undefined);
    assert.strictEqual(resolveTemplatedDefault("${count}", "number", { count: 4.5 }), 4.5);
    assert.strictEqual(resolveTemplatedDefault("${count}", "number", { count: Number.POSITIVE_INFINITY }), undefined);
    assert.strictEqual(resolveTemplatedDefault("${count}", "number", { count: "4.5" }), 4.5);
    assert.strictEqual(resolveTemplatedDefault("${count}", "number", { count: "" }), undefined);
    assert.strictEqual(resolveTemplatedDefault("${count}", "number", { count: "abc" }), undefined);
    assert.strictEqual(resolveTemplatedDefault("${count}", "string", { count: 42 }), "42");
    const list = ["a", "b"];
    const resolvedList = resolveTemplatedDefault("${list}", "array", { list });
    assert.deepStrictEqual(resolvedList, ["a", "b"]);
    assert.notStrictEqual(resolvedList, list);
    const obj = { a: 1 };
    const resolvedObj = resolveTemplatedDefault("${obj}", "object", { obj });
    assert.deepStrictEqual(resolvedObj, { a: 1 });
    assert.notStrictEqual(resolvedObj, obj);
    assert.deepStrictEqual(resolveTemplatedDefault("${obj}", undefined, { obj }), { a: 1 });
    assert.strictEqual(resolveTemplatedDefault("${count}", undefined, { count: 42 }), 42);
    // Mixed ["string", "number"] / ["string", "integer"] evaluates arithmetic when numeric, else interpolates
    assert.strictEqual(resolveTemplatedDefault("(${x} + 1) / 2", ["string", "number"], { x: 4 }), 2.5);
    assert.strictEqual(resolveTemplatedDefault("(${x} + 1) / 2", ["string", "integer"], { x: 4 }), 2);
    assert.strictEqual(resolveTemplatedDefault("${x}s", ["string", "number"], { x: 5 }), "5s");
    // Prototype keys are rejected
    assert.strictEqual(resolveTemplatedDefault("${__proto__.polluted}", "string", {}), undefined);
    assert.strictEqual(resolveTemplatedDefault("${constructor.name}", "string", {}), undefined);
    assert.strictEqual(resolveTemplatedDefault("${a.prototype}", "string", { a: {} }), undefined);
    // Malformed expressions and incompatible types stay undefined
    assert.strictEqual(resolveTemplatedDefault("(${x}", "number", { x: 1 }), undefined);
    assert.strictEqual(resolveTemplatedDefault("${x} +", "number", { x: 1 }), undefined);
    assert.strictEqual(resolveTemplatedDefault("foo * ${x}", "number", { x: 1 }), undefined);
    assert.strictEqual(resolveTemplatedDefault("1 + 2", "number", {}), undefined);
    assert.strictEqual(resolveTemplatedDefault("${bad()}", "string", {}), undefined);
    assert.strictEqual(resolveTemplatedDefault("${unterminated", "string", {}), undefined);
    assert.strictEqual(resolveTemplatedDefault("${flag}", "boolean", { flag: "yes" }), undefined);
    assert.strictEqual(resolveTemplatedDefault("not ${flag}", "boolean", { flag: true }), undefined);
    assert.deepStrictEqual(extractSchemaDefaults(undefined), {});
    assert.deepStrictEqual(extractSchemaDefaults({}), {});
    assert.deepStrictEqual(extractSchemaDefaults({ properties: { bad: true as any } }), {
      defaults: undefined,
      templates: undefined
    });
  }

  @test
  schemaDefaultsAndChainedTemplates() {
    const schema: any = {
      properties: {
        keepAlive: { type: "number", default: 30000 },
        ttl: { type: "integer", [DEFAULT_TEMPLATE_KEYWORD]: "2*${keepAlive}" },
        grace: { type: "integer", [DEFAULT_TEMPLATE_KEYWORD]: "${ttl} + 500" },
        url: { type: "string", default: "resources" },
        folder: { type: "string", [DEFAULT_TEMPLATE_KEYWORD]: "./${url}" },
        zipPath: { type: "string", [DEFAULT_TEMPLATE_KEYWORD]: "dist/${package.version}.zip" },
        cycleA: { type: "number", [DEFAULT_TEMPLATE_KEYWORD]: "${cycleB} + 1" },
        cycleB: { type: "number", [DEFAULT_TEMPLATE_KEYWORD]: "${cycleA} + 1" }
      }
    };
    const extracted = extractSchemaDefaults(schema);
    assert.deepStrictEqual(extracted.defaults, { keepAlive: 30000, url: "resources" });
    assert.strictEqual(extracted.templates?.ttl.template, "2*${keepAlive}");

    const params: any = new Parameters().setSchemaDefaults(schema).load({});
    assert.strictEqual(params.keepAlive, 30000);
    assert.strictEqual(params.ttl, 60000);
    assert.strictEqual(params.grace, 60500);
    assert.strictEqual(params.folder, "./resources");
    // Unresolved external template and cycle both stay undefined without throwing or hanging
    assert.strictEqual(params.zipPath, undefined);
    assert.strictEqual(params.cycleA, undefined);
    assert.strictEqual(params.cycleB, undefined);
    assert.ok(!JSON.stringify(params).includes("defaultTemplates"));

    // Explicit value overrides literal and drives dependent templated defaults
    const custom: any = new Parameters().setSchemaDefaults(schema).load({ keepAlive: 1000, url: "public" });
    assert.strictEqual(custom.ttl, 2000);
    assert.strictEqual(custom.grace, 2500);
    assert.strictEqual(custom.folder, "./public");

    // Explicit falsy value on templated property is preserved
    const explicitZero: any = new Parameters().setSchemaDefaults(schema).load({ ttl: 0, folder: "" });
    assert.strictEqual(explicitZero.ttl, 0);
    assert.strictEqual(explicitZero.grace, 500);
    assert.strictEqual(explicitZero.folder, "");
  }

  @test
  accessorCoercionAndValueObjectTemplates() {
    class SizeParameters extends ServiceParameters {
      get limit(): FileSize | undefined {
        return this.__storage["limit"];
      }
      set limit(value: number | string | FileSize | undefined) {
        this.__storage["limit"] =
          value !== undefined && value !== null ? (value instanceof FileSize ? value : new FileSize(value)) : value;
      }
      burst?: number;
    }
    const schema: any = {
      properties: {
        limit: { type: ["number", "string"], default: "10M" },
        burst: { type: "integer", [DEFAULT_TEMPLATE_KEYWORD]: "2*${limit}" }
      }
    };
    const params = new SizeParameters().setSchemaDefaults(schema).load({});
    assert.ok(params.limit instanceof FileSize);
    assert.strictEqual(params.limit.valueOf(), 10 * 1024 * 1024);
    // Getter-backed FileSize participates in arithmetic templates via valueOf()
    assert.strictEqual(params.burst, 20 * 1024 * 1024);
    // toJSON includes __storage values while omitting internal @NotEnumerable fields
    const serialized = JSON.parse(JSON.stringify(params));
    assert.strictEqual(serialized.burst, 20 * 1024 * 1024);
    assert.deepStrictEqual(serialized.limit, { value: 10 * 1024 * 1024 });
    assert.strictEqual(serialized.__storage, undefined);
    assert.strictEqual(serialized.defaults, undefined);
    // Object.prototype properties are still blocked, and Date is not coerced as a numeric operand
    assert.strictEqual(resolveTemplatedDefault("${toString}", "string", params as any), undefined);
    assert.strictEqual(resolveTemplatedDefault("2*${when}", "number", { when: new Date() }), undefined);
    // HttpServerParameters.requestLimit accepts size strings, FileSize, numbers, and undefined
    const httpParams = new HttpServerParameters();
    httpParams.requestLimit = "10M";
    assert.strictEqual(httpParams.requestLimit, 10 * 1024 * 1024);
    httpParams.requestLimit = new FileSize("2 MB");
    assert.strictEqual(httpParams.requestLimit, 2 * 1024 * 1024);
    httpParams.requestLimit = undefined;
    assert.strictEqual(httpParams.requestLimit, undefined);
  }

  @test
  configurationFactoryAppliesDefaults() {
    class Target {}
    const schema: any = {
      properties: {
        type: { type: "string" },
        keepAlive: { type: "number", default: 1000 },
        ttl: { type: "number" },
        region: { type: "string", default: "us-east-1" }
      }
    };
    installConfigurationFactories(Target, DefaultedParameters, schema);
    const params = (Target as any).createConfiguration({ type: "Test", region: "eu-west-1", unknown: true });
    assert.ok(params instanceof DefaultedParameters);
    assert.strictEqual(params.keepAlive, 1000);
    assert.strictEqual(params.ttl, 2000);
    assert.strictEqual(params.region, "eu-west-1");
    assert.strictEqual((params as any).unknown, undefined);
    // No defaults in the schema: the parameters class decides alone
    const bareSchema: any = { properties: { type: {}, keepAlive: {}, ttl: {}, region: {} } };
    installConfigurationFactories(Target, DefaultedParameters, bareSchema);
    assert.strictEqual((Target as any).createConfiguration({}).keepAlive, undefined);
    // A parameters class that does not extend Parameters is left alone
    class Custom {
      loaded: any;
      load(params: any) {
        this.loaded = params;
        return this;
      }
    }
    installConfigurationFactories(Target, Custom as any, schema);
    assert.deepStrictEqual((Target as any).createConfiguration({ ttl: 1 }).loaded, { ttl: 1 });
  }

  @test
  schemaDefaultsFollowTheParametersClass() {
    class OwnParameters extends ServiceParameters {
      keepAlive?: number;
      region?: string;
    }
    class ChildParameters extends OwnParameters {}
    class Target {}
    class SubTarget extends Target {}
    const schema: any = {
      properties: { keepAlive: { type: "number", default: 1000 }, region: { type: "string", default: "us" } }
    };
    installConfigurationFactories(Target, OwnParameters, schema);
    // Built without the factory
    assert.strictEqual(new OwnParameters().load({}).keepAlive, 1000);
    assert.strictEqual(new OwnParameters().load({ keepAlive: 5 }).keepAlive, 5);
    // A subclass without a schema of its own
    assert.strictEqual(new ChildParameters().load({}).region, "us");
    // A subclass of the service: the defaults, without the filter
    const inherited = (SubTarget as any).createConfiguration({ other: 1 });
    assert.strictEqual(inherited.keepAlive, 1000);
    assert.strictEqual(inherited.other, 1);
    // The base class is shared by the services without parameters: it never gets the defaults of one of them
    installConfigurationFactories(Target, ServiceParameters, schema);
    assert.strictEqual((new ServiceParameters().load({}) as any).keepAlive, undefined);
    // A schema without defaults removes the former ones
    registerParametersDefaults(OwnParameters, { properties: {} });
    assert.strictEqual(new OwnParameters().load({}).keepAlive, undefined);

    // By name, for the tests: the class of the sources is not the one that the module declares
    class NamedParameters extends ServiceParameters {
      size?: number;
    }
    registerParametersDefaultsByName("NamedParameters", { properties: { size: { default: 1 } } });
    registerParametersDefaultsByName("NamedParameters", { properties: { size: { default: 1 } } });
    assert.strictEqual(new NamedParameters().load({}).size, 1);
    // From the module of a package
    class ModuleParameters extends ServiceParameters {
      size?: number;
    }
    class BeanParameters extends ServiceParameters {
      size?: number;
    }
    const folder = mkdtempSync(join(tmpdir(), "webda-defaults-"));
    try {
      const Schema = { properties: { size: { default: 3 } } };
      writeFileSync(
        join(folder, "webda.module.json"),
        JSON.stringify({
          moddas: {
            "Test/Module": { Configuration: "lib/module:ModuleParameters", Schema },
            "Test/Plain": { Configuration: "lib/plain:ServiceParameters", Schema },
            "Test/NoSchema": { Configuration: "lib/none:NamedParameters" },
            "Test/NoParameters": {}
          }
        })
      );
      useSchemaDefaults(folder);
      assert.strictEqual(new ModuleParameters().load({}).size, 3);
      assert.strictEqual((new ServiceParameters().load({}) as any).size, undefined);
      writeFileSync(
        join(folder, "webda.module.json"),
        JSON.stringify({ beans: { "Test/Bean": { Configuration: "lib/bean:BeanParameters", Schema } } })
      );
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(folder);
      try {
        useSchemaDefaults();
      } finally {
        cwd.mockRestore();
      }
      assert.strictEqual(new BeanParameters().load({}).size, 3);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    // Two classes of this name with different defaults: none is applied
    registerParametersDefaultsByName("NamedParameters", { properties: { size: { default: 2 } } });
    assert.strictEqual(new NamedParameters().load({}).size, undefined);
  }

  @test
  sharedParameterWatchersTrackDynamicDependencies() {
    const empty = new Parameters().load();
    let untracked = 0;
    empty.with(() => {
      untracked++;
    });
    empty.update({}, {});
    assert.strictEqual(untracked, 1);
    assert.ok(!JSON.stringify(empty).includes("watchers"));
    const params = new TestParameters();
    let calls = 0;
    params.with(current => {
      calls++;
      if (current.random && current.random) void current.value;
      else void current.permissions;
    });
    params.update({ random: true }, { random: true });
    params.update({ value: 2 }, { value: true });
    assert.strictEqual(calls, 3);
    let read = true;
    params.with(current => {
      if (read) void current.value;
    });
    read = false;
    params.update({ value: 3 }, { value: true });
  }

  @test
  trackedParametersTellWhatWasReadAtTheStart() {
    const params = Parameters.tracked(new TestParameters().load({ permissions: ["A"], random: true, value: 1 }));
    // Read at the start, without a callback to follow it
    void params.random;
    let sorted: string[] = [];
    // Read on the parameters and not on the argument: seen while the callback is synchronous
    params.with(() => {
      sorted = [...params.permissions].sort();
    });
    assert.deepStrictEqual(Parameters.getStartReads(params), ["random"]);
    Parameters.started(params);
    // Read when it is needed
    void params.value;
    assert.deepStrictEqual(Parameters.getStartReads(params), ["random"]);
    params.update({ permissions: ["C", "B"] }, { permissions: [] });
    assert.deepStrictEqual(sorted, ["B", "C"]);
    // Methods are not parameters, and writes go to the parameters
    params.value = 5;
    assert.strictEqual(JSON.parse(JSON.stringify(params)).value, 5);
    assert.ok(params instanceof TestParameters);
  }

  @test
  async asynchronousCallbacksReleaseTheirFormerRun() {
    const params = new TestParameters().load({ permissions: [], random: true, value: 1 });
    const events: string[] = [];
    const returned = params.with(async current => {
      const value = current.value;
      await new Promise(resolve => setImmediate(resolve));
      events.push(`open ${value}`);
      return async () => {
        events.push(`close ${value}`);
      };
    });
    assert.ok(returned instanceof Promise);
    assert.strictEqual(await returned, params);
    let computed = 0;
    params.with(current => {
      computed += current.value;
      return () => {
        events.push("undo");
      };
    });
    // The synchronous ones run while the values are loaded, the other ones are awaited
    const updated = params.update({ value: 2 }, { value: [] });
    assert.strictEqual(computed, 3);
    assert.deepStrictEqual(events, ["open 1", "undo"]);
    await updated;
    assert.deepStrictEqual(events, ["open 1", "undo", "close 1", "open 2"]);
    // Each kind on its own, and nothing for a parameter that no callback read
    assert.strictEqual(Parameters.notify(params, ["random"], true), undefined);
    assert.strictEqual(Parameters.notify(params, ["value"], false), undefined);
    assert.strictEqual(computed, 5);
    // The error of a callback is the one of the change, once the other callbacks are done
    params.with(async current => {
      if (current.value === 3) throw new Error("refused");
    });
    await assert.rejects(async () => params.update({ value: 3 }, { value: [] }), /refused/);
    assert.strictEqual(events.at(-1), "open 3");
    // A callback that fails on its first run is not kept: its owner registers it again
    let runs = 0;
    const first = params.with(async current => {
      runs++;
      if (current.value === 3) throw new Error("not started");
    });
    await assert.rejects(first, /not started/);
    await params.update({ value: 4 }, { value: [] });
    assert.strictEqual(runs, 1);
    // The callbacks of an init() that failed are forgotten, and what they created is released
    const count = Parameters.watching(params);
    let released = 0;
    params.with(current => {
      void current.random;
      return () => {
        released++;
      };
    });
    await Parameters.forget(params, count);
    assert.strictEqual(Parameters.watching(params), count);
    assert.strictEqual(released, 1);
    params.update({ random: false }, { random: [] });
    assert.strictEqual(released, 1);
  }

  @test
  serviceParameters() {
    let patch = 0;
    const perms = new TestParameters().load({
      permissions: ["RANDOM", "PRODUCT_1"],
      random: true,
      value: 123
    });
    perms.with((params: any) => {
      params.permissions.sort();
      patch++;
    });
    assert.strictEqual(patch, 1);
    perms.update(
      {
        permissions: ["RANDOM", "PRODUCT_1"],
        random: true,
        value: 124
      },
      { random: [], value: [] }
    );
    assert.strictEqual(patch, 1);
    assert.strictEqual(perms.random, true);
    perms.update(
      {
        permissions: ["RANDOM2", "PRODUCT_2"],
        random: true,
        value: 124
      },
      { permissions: [] }
    );
    assert.deepStrictEqual(perms.permissions, ["PRODUCT_2", "RANDOM2"]);
    assert.strictEqual(patch, 2);
  }

  @test
  async callbackHandedDuringARefusedChangeRunsAgainAtTheNextOne() {
    class Handed extends ServiceParameters {
      a: number;
      b: string;
    }
    const params = new Handed().load({ a: 1, b: "ok" });
    const seen: any[] = [];
    let failing = false;
    // Synchronous callback whose teardown is asynchronous
    params.with(({ a }) => {
      seen.push(a);
      return async () => {};
    });
    // Synchronous callback that returns a promise at its second run
    const later: any[] = [];
    params.with(({ a }) => {
      later.push(a);
      return later.length === 2 ? Promise.resolve() : undefined;
    });
    params.with(({ b }) => {
      if (b === "bad") throw new Error("refused");
    });
    // A refused change, as Core applies it: the former values are back and the synchronous pass runs again
    const restore = params.snapshot();
    params.load({ a: 2, b: "bad" });
    assert.throws(() => Parameters.notify(params, ["a", "b"], false), /refused/);
    restore();
    Parameters.notify(params, ["a", "b"], false);
    await new Promise(resolve => setTimeout(resolve, 5));
    // Both ran again with the former value
    assert.strictEqual(seen.at(-1), 1);
    assert.deepStrictEqual(later, [1, 2, 1]);
    // The next change runs them
    params.load({ a: 3, b: "ok" });
    Parameters.notify(params, ["a"], false);
    await Parameters.notify(params, ["a"], true);
    assert.strictEqual(seen.at(-1), 3);
    assert.strictEqual(later.at(-1), 3);
    // A run that fails after a change was given back is logged: nothing awaits it
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors: any[] = [];
    const listener = (msg: any) => msg.type === "log" && msg.log?.level === "ERROR" && errors.push(msg.log.args);
    useWorkerOutput().on("message", listener);
    try {
      const other = new Handed().load({ a: 1, b: "ok" });
      other.with(({ a }) => {
        if (failing) throw new Error("cannot connect");
        return a === 2 ? Promise.resolve() : undefined;
      });
      other.with(({ b }) => {
        if (b === "bad") throw new Error("refused");
      });
      other.load({ a: 2, b: "bad" });
      assert.throws(() => Parameters.notify(other, ["a", "b"], false), /refused/);
      failing = true;
      other.load({ a: 1, b: "ok" });
      Parameters.notify(other, ["a", "b"], false);
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(errors.some(args => String(args[0]).includes("Parameters.with")));
    } finally {
      useWorkerOutput().off("message", listener);
      log.mockRestore();
    }
  }
}
