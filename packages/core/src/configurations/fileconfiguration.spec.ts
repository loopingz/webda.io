import { suite, test } from "@webda/test";
import * as assert from "assert";
import { existsSync, unlinkSync, writeFileSync } from "fs";
import { WebdaApplicationTest } from "../test/application.js";
import { getCommonJS } from "@webda/utils";
import { FileConfigurationService } from "./fileconfiguration.service.js";
import { useDynamicService } from "../core/hooks.js";
import { useCoreEvents } from "../events/events.js";
import { vi } from "vitest";
const { __dirname } = getCommonJS(import.meta.url);

// The service polls its file with the default interval of fs.watchFile, 5 seconds: poll faster here
vi.mock("fs", async importOriginal => {
  const fs = await importOriginal<typeof import("fs")>();
  return {
    ...fs,
    watchFile: (path: string, listener: any) => fs.watchFile(path, { interval: 20 }, listener)
  };
});

class FileConfigurationAbstractTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return {
      application: {
        ignoreBeans: true,
        configurationService: "FileConfigurationService"
      },
      services: {
        TestStore: {
          type: "MemoryStore"
        },
        SampleService: {
          type: "WebdaTest/FakeService",
          email: {
            text: "Test",
            mailer: "DefinedMailer"
          }
        },
        DefinedMailer: {
          type: "WebdaTest/Mailer"
        },
        FileConfigurationService: {
          type: "Webda/FileConfiguration",
          source: "./test/my-cnf.json",
          default: {
            services: {
              SampleService: {
                email: {
                  text: "DefaultTest"
                }
              }
            }
          }
        }
      }
    };
  }
}

@suite
class FileConfigurationServiceTest extends FileConfigurationAbstractTest {
  async beforeAll() {
    this.cleanFiles.push(__dirname + "/../../test/my-cnf.json");
    writeFileSync(
      __dirname + "/../../test/my-cnf.json",
      JSON.stringify(
        {
          services: {
            SampleService: {
              email: {
                text: "ConfigTest"
              }
            },
            ImplicitBean: {
              implicit: "ok"
            }
          }
        },
        undefined,
        2
      )
    );
    await super.beforeAll();
  }

  @test
  async initialLoad() {
    const auth = useDynamicService<any>("SampleService");
    assert.strictEqual(auth.getParameters().email!.text, "ConfigTest");
    assert.strictEqual(auth.getParameters().email!.mailer, "DefinedMailer");
    await new Promise<void>(resolve => {
      let ok = false;
      useCoreEvents(
        "Webda.Configuration.Applied",
        () => {
          ok = true;
          resolve();
        },
        true
      );
      // Github fs watcher seems to have some issue
      setTimeout(async () => {
        if (!ok) {
          console.log("WARN: Bypass the fs.watch");
          await this.getService<FileConfigurationService>("FileConfigurationService")
            // @ts-ignore
            .checkUpdate();
          resolve();
        }
      }, 30000);
      writeFileSync(
        __dirname + "/../../test/my-cnf.json",
        JSON.stringify(
          {
            services: {
              SampleService: {
                email: {
                  text: "Plop"
                }
              }
            }
          },
          undefined,
          2
        )
      );
    });

    assert.strictEqual(auth.getParameters().email!.text, "Plop");
    assert.strictEqual(auth.getParameters().email!.mailer, "DefinedMailer");
  }
}

@suite
class FileConfigurationNoReloadServiceTest extends FileConfigurationAbstractTest {
  async beforeAll() {
    writeFileSync(
      __dirname + "/../../test/my-cnf.json",
      JSON.stringify(
        {
          services: {
            SampleService: {
              email: {
                text: "Test2"
              }
            }
          }
        },
        undefined,
        2
      )
    );
    await super.beforeAll();
  }

  @test
  async initialLoad() {
    const auth = useDynamicService<any>("SampleService");
    assert.strictEqual(auth.getParameters().email?.text, "Test2");
    assert.strictEqual(auth.getParameters().email?.mailer, "DefinedMailer");
  }
}

@suite
class FileConfigurationNoReloadMissingServiceTest extends FileConfigurationAbstractTest {
  getTestConfiguration() {
    const cfg: any = super.getTestConfiguration();
    cfg.services.FileConfigurationService.default.services.SampleService.email.text = "Test";
    return cfg;
  }

  async beforeAll() {
    const filename = __dirname + "/../../test/my-cnf.json";
    if (existsSync(filename)) {
      unlinkSync(filename);
    }
    await super.beforeAll();
  }

  @test
  async initialLoad() {
    const auth = useDynamicService<any>("SampleService");
    assert.strictEqual(auth.getParameters().email?.text, "Test");
    assert.strictEqual(auth.getParameters().email?.mailer, "DefinedMailer");
  }
}

@suite
class FileConfigurationMissingFileNoDefaultTest extends FileConfigurationAbstractTest {
  getTestConfiguration() {
    const cfg: any = super.getTestConfiguration();
    cfg.services.FileConfigurationService.default = undefined;
    cfg.services.FileConfigurationService.source = "./test/my-missing-file.json";
    return cfg;
  }

  async beforeAll() {
    // The start is the one of the test
  }

  @test
  async stopsTheStart() {
    const filename = __dirname + "/../../test/my-missing-file.json";
    if (existsSync(filename)) {
      unlinkSync(filename);
    }
    const core = await this.buildWebda();
    await assert.rejects(() => core.init(), /Configuration file not found: .*my-missing-file\.json/);
    assert.ok(!existsSync(filename));
  }
}

@suite
class FileConfigurationMissingFileTest extends FileConfigurationAbstractTest {
  getTestConfiguration() {
    const cfg: any = super.getTestConfiguration();
    cfg.services.FileConfigurationService.source = "./test/my-missing-file.json";
    return cfg;
  }

  async beforeAll(init?: boolean): Promise<void> {
    await super.beforeAll(init);
    // throw new Error("STOP");
  }

  async beforeEach() {
    const filename = __dirname + "/../../test/my-missing-file.json";
    if (existsSync(filename)) {
      unlinkSync(filename);
    }
    await super.beforeEach();
  }

  @test
  async initialLoad() {
    const auth = useDynamicService<any>("SampleService");
    assert.strictEqual(auth.getParameters().email?.text, "DefaultTest");
  }
}

/**
 * A configuration service that cannot be created stops the application with its reason
 */
@suite
class FileConfigurationInvalidParametersTest extends FileConfigurationAbstractTest {
  getTestConfiguration() {
    const cfg: any = super.getTestConfiguration();
    // A deployment adding `sources` over the base `source`
    cfg.services.FileConfigurationService.sources = ["./test/my-other-cnf.json"];
    return cfg;
  }

  async beforeAll() {
    // The Core is built by the test
  }

  @test
  async createErrorIsReported() {
    const core = await this.buildWebda();
    await assert.rejects(
      () => core.resolve(),
      (err: Error) => {
        assert.match(err.message, /Cannot create configuration service FileConfigurationService: /);
        assert.match(err.message, /Cannot use both source and sources/);
        assert.match((err.cause as any)?.code, /CONFIGURATION_SOURCE_BOTH/);
        return true;
      }
    );
  }
}
