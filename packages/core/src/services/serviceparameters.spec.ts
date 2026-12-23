import { suite, test } from "@webda/test";
import { installConfigurationFactories } from "../application/application.js";
import { Parameters } from "../application/parameters.js";
import { ServiceParameters } from "./serviceparameters.js";
import * as assert from "assert";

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
  configurationFactoryAppliesDefaults() {
    class Target {}
    const schema: any = { properties: { type: {}, keepAlive: {}, ttl: {}, region: {} } };
    installConfigurationFactories(Target, DefaultedParameters, schema, { keepAlive: 1000, region: "us-east-1" });
    const params = (Target as any).createConfiguration({ type: "Test", region: "eu-west-1", unknown: true });
    assert.ok(params instanceof DefaultedParameters);
    assert.strictEqual(params.keepAlive, 1000);
    assert.strictEqual(params.ttl, 2000);
    assert.strictEqual(params.region, "eu-west-1");
    assert.strictEqual((params as any).unknown, undefined);
    // No defaults in the module: the parameters class decides alone
    installConfigurationFactories(Target, DefaultedParameters, schema);
    assert.strictEqual((Target as any).createConfiguration({}).keepAlive, undefined);
    // A parameters class that does not extend Parameters is left alone
    class Custom {
      loaded: any;
      load(params: any) {
        this.loaded = params;
        return this;
      }
    }
    installConfigurationFactories(Target, Custom as any, schema, { keepAlive: 1000 });
    assert.deepStrictEqual((Target as any).createConfiguration({ ttl: 1 }).loaded, { ttl: 1 });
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
}
