import { suite, test } from "@webda/test";
import { FileUtils } from "@webda/utils";
import * as assert from "assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebdaApplicationTest } from "../test/application.js";
import { TestApplication } from "../test/objects.js";
import { UnpackedConfiguration } from "../application/iconfiguration.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useCore } from "../core/hooks.js";

/**
 * Probe service that records which lifecycle hooks ran.
 * Used to verify that `Core.resolve()` runs constructor + resolve but NOT
 * init, and that `Core.init()` runs all three.
 */
class ProbeService extends Service<ServiceParameters> {
  static createConfiguration = () => new ServiceParameters();
  static filterParameters = (params: any) => params;

  resolveCalled = false;
  initCalled = false;

  resolve(): this {
    super.resolve();
    this.resolveCalled = true;
    return this;
  }

  async init(): Promise<this> {
    await super.init();
    this.initCalled = true;
    return this;
  }
}

/**
 * A configuration copied from an output where the secrets are masked
 */
@suite
class MaskedConfigurationTest extends WebdaApplicationTest {
  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      parameters: { ignoreBeans: true, shared: "********" },
      services: {
        Probe: { type: "WebdaTest/ProbeService", token: "********", label: "********" },
        Other: { type: "WebdaTest/ProbeService", shared: "value" }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("WebdaTest/ProbeService", ProbeService);
    app["baseConfiguration"].cachedModules.schemas["WebdaTest/ProbeService"] = {
      type: "object",
      "x-webda-secret": ["token", "shared"]
    } as any;
  }

  async beforeAll(): Promise<void> {
    await super.beforeAll(false);
  }

  get expected(): string {
    return "services.Probe.token, parameters.shared";
  }

  @test
  async refusesToStart(): Promise<void> {
    await assert.rejects(
      () => useCore().resolve(),
      (err: any) =>
        err.getCode() === "MASKED_SECRET" && err.message.includes(this.expected) && !err.message.includes("label")
    );
    assert.strictEqual(useCore().getServices().Probe, undefined, "no service is created");
  }
}

/**
 * The same with a YAML file, whose maps are not plain objects
 */
@suite
class MaskedYAMLConfigurationTest extends MaskedConfigurationTest {
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app["baseConfiguration"].cachedModules.schemas["WebdaTest/ProbeService"]["x-webda-secret"] = [
      "jwt.key",
      "clients.secret",
      "opted.out"
    ];
    const folder = mkdtempSync(join(tmpdir(), "webda-masked-"));
    try {
      const file = join(folder, "webda.config.yaml");
      writeFileSync(
        file,
        `services:
  Probe:
    type: WebdaTest/ProbeService
    label: "********"
    jwt:
      key: "********"
    clients:
      - secret: mine
      - secret: "********"
    opted:
      out: crypt:none:********
`
      );
      app["baseConfiguration"].services = FileUtils.load(file).services;
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  get expected(): string {
    return "The value of services.Probe.jwt.key, services.Probe.clients[1].secret, services.Probe.opted.out is";
  }
}

/**
 * Verify the split between Core.resolve() (construction + service.resolve())
 * and Core.init() (resolve + service.init()).
 *
 * The suite shares a single Core across tests (WebdaApplicationTest pattern),
 * so we drive the phase changes sequentially and assert behavior at each step.
 */
@suite
class CoreResolveTest extends WebdaApplicationTest {
  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      parameters: {
        ignoreBeans: true
      },
      services: {
        Probe: {
          type: "WebdaTest/ProbeService"
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("WebdaTest/ProbeService", ProbeService);
  }

  /**
   * Override to skip default init() — tests drive the phase explicitly.
   */
  async beforeAll(): Promise<void> {
    await super.beforeAll(false);
  }

  /**
   * After Core.resolve(), services are constructed and their resolve() ran,
   * but init() has NOT been called. Calling Core.init() afterwards must then
   * invoke service.init() without re-running constructor/resolve.
   */
  @test
  async resolveThenInit(): Promise<void> {
    const core = useCore();
    // Phase 1: resolve() only — no service.init().
    await core.resolve();
    const probe = core.getService<ProbeService>("Probe");
    assert.ok(probe, "Probe service should be constructed after resolve()");
    assert.strictEqual(probe.resolveCalled, true, "Service.resolve() must run during Core.resolve()");
    assert.strictEqual(probe.initCalled, false, "Service.init() must NOT run during Core.resolve()");

    // Phase 2: init() — services are already resolved, init() must still run.
    await core.init();
    assert.strictEqual(probe.initCalled, true, "Service.init() must run when Core.init() follows Core.resolve()");
    // Same instance — no double-construction.
    assert.strictEqual(core.getService<ProbeService>("Probe"), probe);
  }
}
