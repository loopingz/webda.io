import { suite, test } from "@webda/test";
import { FileUtils } from "@webda/utils";
import * as assert from "assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { ConfigurationService } from "../configurations/configuration.service.js";
import { runWithInstanceStorage } from "../core/instancestorage.js";
import { applyDeployment, getDeploymentUnitServices } from "./deployment.js";
import { UnpackedApplication } from "./unpackedapplication.js";

/** The formats of a base file and of the file merged on it */
const FORMATS = [
  ["json", "json"],
  ["json", "yaml"],
  ["yaml", "json"],
  ["yaml", "yaml"]
];

/**
 * The files of a configuration are merged the same way in JSON and in YAML
 */
@suite
class ConfigurationMergeTest {
  dir: string;

  beforeEach() {
    this.dir = mkdtempSync(join(tmpdir(), "webda-merge-"));
  }

  afterEach() {
    rmSync(this.dir, { recursive: true, force: true });
  }

  /**
   * Write a configuration file
   * @param name - file name, without its extension
   * @param format - json or yaml
   * @param content - its content
   * @returns the path of the file
   */
  write(name: string, format: string, content: any): string {
    const file = join(this.dir, `${name}.${format}`);
    writeFileSync(file, format === "yaml" ? stringify(content) : JSON.stringify(content));
    return file;
  }

  @test
  async deploymentOfAnApplication() {
    mkdirSync(join(this.dir, "deployments"));
    writeFileSync(join(this.dir, "package.json"), JSON.stringify({ name: "merge-test", version: "1.0.0" }));
    for (const [base, overlay] of FORMATS) {
      const files = [
        this.write("webda.config", base, {
          version: 4,
          parameters: { apiUrl: "http://localhost", list: ["a", "b"], nested: { a: 1, b: { c: 1, d: 1 } } },
          services: {
            Rest: { type: "Webda/MemoryStore", operations: ["Post.Get"], options: { x: 1, deep: { k: 1 } } },
            Other: { type: "Webda/MemoryStore" }
          },
          models: {
            "Test/User": { parameters: { days: 30 }, behaviors: { mfa: { purpose: "login", methods: ["a"] } } }
          }
        }),
        this.write("deployments/Production", overlay, {
          parameters: { list: ["c"], nested: { b: { d: 2 } } },
          services: { Rest: { url: "/api", options: { deep: { l: 2 } } }, Added: { type: "Webda/MemoryStore" } },
          models: { "Test/User": { behaviors: { mfa: { methods: ["b"] } } } }
        })
      ];
      await runWithInstanceStorage({}, async () => {
        const app = new UnpackedApplication(this.dir);
        app.setCurrentDeployment("Production");
        await app.load();
        const { parameters, services, models } = JSON.parse(JSON.stringify(app.getConfiguration()));
        const message = `${base} and ${overlay}`;
        assert.deepStrictEqual(
          { apiUrl: parameters.apiUrl, list: parameters.list, nested: parameters.nested },
          { apiUrl: "http://localhost", list: ["c"], nested: { a: 1, b: { c: 1, d: 2 } } },
          message
        );
        assert.deepStrictEqual(
          services.Rest,
          {
            type: "Webda/MemoryStore",
            operations: ["Post.Get"],
            options: { x: 1, deep: { k: 1, l: 2 } },
            url: "/api"
          },
          message
        );
        assert.strictEqual(services.Other.type, "Webda/MemoryStore", message);
        assert.strictEqual(services.Added.type, "Webda/MemoryStore", message);
        assert.deepStrictEqual(
          models["Test/User"],
          { parameters: { days: 30 }, behaviors: { mfa: { purpose: "login", methods: ["b"] } } },
          message
        );
      });
      files.forEach(file => rmSync(file));
    }
  }

  @test
  importsOfAConfiguration() {
    const app = Object.create(UnpackedApplication.prototype) as UnpackedApplication;
    app.getPath = (path: string) => path;
    for (const [imported, local] of FORMATS) {
      const file = this.write("import", imported, {
        parameters: { list: [1], nested: { a: 1, b: 1 } },
        services: { Rest: { type: "Webda/MemoryStore", options: { x: 1 } } }
      });
      const main = this.write("main", local, {
        version: 4,
        $import: [file],
        parameters: { list: [2], nested: { b: 2 } },
        services: { Rest: { options: { y: 2 } } }
      });
      assert.deepStrictEqual(
        JSON.parse(JSON.stringify(app.completeConfiguration(FileUtils.load(main)))),
        {
          version: 4,
          $import: [file],
          // The lists of an import are concatenated
          parameters: { list: [1, 2], nested: { a: 1, b: 2 } },
          services: { Rest: { type: "Webda/MemoryStore", options: { x: 1, y: 2 } } }
        },
        `${imported} and ${local}`
      );
    }
  }

  @test
  resourcesOfTheUnits() {
    for (const format of ["json", "yaml"]) {
      const file = this.write("units", format, {
        resources: { region: "a", Tags: { team: "a", list: [1] } },
        units: [{ name: "Stack", type: "Webda/Deployer", Tags: { app: "b", list: [2] } }]
      });
      assert.deepStrictEqual(
        getDeploymentUnitServices(FileUtils.load(file)),
        { Stack: { type: "Webda/Deployer", region: "a", Tags: { team: "a", app: "b", list: [2] } } },
        format
      );
    }
  }

  @test
  async sourcesOfTheConfigurationService() {
    for (const [first, second] of FORMATS) {
      const files = [
        this.write("first", first, {
          services: { Rest: { options: { x: 1 }, list: [1] } },
          parameters: { p: { a: 1 } }
        }),
        this.write("second", second, {
          services: { Rest: { options: { y: 2 }, list: [2] } },
          parameters: { p: { b: 2 } }
        })
      ];
      const service: any = Object.create(ConfigurationService.prototype);
      service.parameters = {};
      service.getName = () => "Configuration";
      service.sources = files.map(id => ({
        id,
        service: { getConfiguration: async (path: string) => FileUtils.load(path) }
      }));
      assert.deepStrictEqual(
        JSON.parse(JSON.stringify(await service.loadConfiguration())),
        { services: { Rest: { options: { x: 1, y: 2 }, list: [1, 2] } }, parameters: { p: { a: 1, b: 2 } } },
        `${first} and ${second}`
      );
    }
  }

  @test
  otherValuesAreKept() {
    const date = new Date();
    const run = () => "result";
    const configuration: any = { version: 4, parameters: { nested: { date, run } }, services: {} };
    applyDeployment(configuration, { parameters: { nested: { a: null } } });
    assert.strictEqual(configuration.parameters.nested.date, date);
    assert.strictEqual(configuration.parameters.nested.run, run);
    assert.strictEqual(configuration.parameters.nested.a, null);
    const empty: any = { version: 4 };
    applyDeployment(empty, { parameters: { a: 1 }, services: { Rest: { type: "Webda/MemoryStore" } } });
    assert.deepStrictEqual(empty, {
      version: 4,
      parameters: { a: 1 },
      services: { Rest: { type: "Webda/MemoryStore" } }
    });
  }
}
