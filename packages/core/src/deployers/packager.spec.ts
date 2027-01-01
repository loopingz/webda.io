import { execFileSync } from "node:child_process";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getMachineId } from "../core/hooks.js";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import {
  getDeployedConfiguration,
  getPackagedMode,
  PACKAGED_CONFIGURATION,
  REGISTRY_KEY_ENV,
  PACKAGED_INLINE_KEY,
  PACKAGED_MARKER,
  packageApplication,
  writeApplicationPackage
} from "./packager.js";

/**
 * Write a file, creating its folders
 * @param file - the file path
 * @param content - the content, objects are written as JSON
 */
function write(file: string, content: any = "") {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

/**
 * Write a package
 * @param dir - the package folder
 * @param pkg - the package.json content
 * @param files - other files relative to the folder
 */
function writePackage(dir: string, pkg: any, files: string[] = ["index.js"]) {
  write(join(dir, "package.json"), pkg);
  files.forEach(file => write(join(dir, file), `// ${pkg.name} ${file}`));
}

@suite
class PackagerTest {
  root: string;
  appPath: string;

  /**
   * Create a workspace: the app, a linked workspace package, npm and pnpm style dependencies
   *
   * app -> a@1 (npm, depends on b@2), b@1 (pnpm symlink), lib (workspace link, depends on c), d (missing, optional)
   */
  async beforeEach() {
    this.root = realpathSync(mkdtempSync(join(tmpdir(), "webda-packager-")));
    this.appPath = join(this.root, "app");
    writePackage(
      this.appPath,
      {
        name: "app",
        version: "1.0.0",
        type: "module",
        dependencies: { a: "1", b: "1", lib: "workspace:*" },
        optionalDependencies: { d: "1" },
        devDependencies: { dev: "1" }
      },
      ["lib/app.js", "lib/app.d.ts", "src/app.ts", "README.md", ".env", "webda.config.jsonc", "deployments/Prod.json"]
    );
    // npm style: a depends on b@2 nested in its own node_modules
    writePackage(join(this.appPath, "node_modules/a"), { name: "a", version: "1.0.0", dependencies: { b: "2" } });
    writePackage(join(this.appPath, "node_modules/a/node_modules/b"), { name: "b", version: "2.0.0" });
    // pnpm style: b@1 is a symlink to the store
    writePackage(join(this.root, "node_modules/.pnpm/b@1.0.0/node_modules/b"), { name: "b", version: "1.0.0" }, [
      "index.js",
      "lib/b.js"
    ]);
    symlinkSync(join(this.root, "node_modules/.pnpm/b@1.0.0/node_modules/b"), join(this.appPath, "node_modules/b"));
    // workspace link: only the package.json `files` are packaged
    writePackage(
      join(this.root, "packages/lib"),
      { name: "lib", version: "1.0.0", files: ["lib"], dependencies: { c: "1" } },
      ["lib/index.js", "src/index.ts"]
    );
    symlinkSync(join(this.root, "packages/lib"), join(this.appPath, "node_modules/lib"));
    // c is hoisted at the workspace root
    writePackage(join(this.root, "node_modules/c"), { name: "c", version: "1.0.0" });
    writePackage(join(this.appPath, "node_modules/dev"), { name: "dev", version: "1.0.0" });
  }

  async afterEach() {
    rmSync(this.root, { recursive: true, force: true });
  }

  /**
   * Fake application loaded from the workspace
   * @returns the application
   */
  getApp(): any {
    const appPath = this.appPath;
    return {
      applicationPath: appPath,
      completeNamespace: (type: string) => type,
      getSchema: () => undefined,
      getCurrentDeployment: () => "Prod",
      getDeployment: () => ({ units: [{ name: "Stack", type: "Webda/CloudFormationDeployer" }] }),
      getLoadedModules: () => [],
      getProductionModules() {
        return this.getConfiguration().cachedModules;
      },
      getConfiguration: () => ({
        version: 4,
        parameters: { apiUrl: "https://api" },
        services: { store: { type: "Webda/MemoryStore" }, Stack: { type: "Webda/CloudFormationDeployer" } },
        cachedModules: {
          project: { package: { name: "app", version: "1.0.0" }, webda: {}, deployment: { name: "Prod" } },
          moddas: {
            "Webda/MemoryStore": { Import: "../packages/lib/lib/index:MemoryStore" },
            "App/Local": { Import: "lib/app:Local" },
            "B/Service": { Import: "../node_modules/.pnpm/b@1.0.0/node_modules/b/lib/b:Service" }
          },
          beans: {},
          models: { "App/Model": { Import: "lib/app:Model" } },
          schemas: {}
        }
      })
    };
  }

  @test
  async files() {
    const { files } = await packageApplication(this.getApp());
    const targets = files.map(file => file.target).sort();
    assert.deepStrictEqual(targets, [
      ".webda/packaged.json",
      "lib/app.js",
      "node_modules/a/index.js",
      "node_modules/a/node_modules/b/index.js",
      "node_modules/a/node_modules/b/package.json",
      "node_modules/a/package.json",
      "node_modules/b/index.js",
      "node_modules/b/lib/b.js",
      "node_modules/b/package.json",
      "node_modules/c/index.js",
      "node_modules/c/package.json",
      "node_modules/lib/lib/index.js",
      "node_modules/lib/package.json",
      "package.json",
      "webda.config.json"
    ]);
    // Symlinked packages are copied from their real location
    assert.strictEqual(
      files.find(file => file.target === "node_modules/b/lib/b.js").source,
      join(this.root, "node_modules/.pnpm/b@1.0.0/node_modules/b/lib/b.js")
    );
  }

  @test
  async whatTheServicesReadAtRuntime() {
    write(join(this.appPath, ".webda/app.proto"), 'syntax = "proto3";');
    write(join(this.appPath, ".webda/operations.json"), "{}");
    write(join(this.appPath, ".webda/cache"), "");
    for (const folder of ["webui", "static", "data/files", "packaged/deep"]) {
      write(join(this.appPath, folder, "index.html"), "");
    }
    const pkg = JSON.parse(readFileSync(join(this.appPath, "package.json")).toString());
    write(join(this.appPath, "package.json"), { ...pkg, files: ["lib", "packaged"] });
    const app = this.getApp();
    const configuration = app.getConfiguration();
    Object.assign(configuration.services, {
      UI: { type: "ResourceService", url: "ui", folder: "./webui" },
      Static: { type: "Webda/ResourceService", url: "/static" },
      NotBuilt: { type: "Webda/ResourceService", url: "app", folder: "out" },
      Files: { type: "App/Files", storage: { folder: "./data/files", prefix: "./none" }, name: "webui" },
      Packaged: { type: "Webda/ResourceService", folder: "./packaged/deep/" },
      Page: { type: "Webda/ResourceService", folder: "lib/app.js" },
      Root: { type: "App/Files", root: "./" }
    });
    app.getConfiguration = () => configuration;
    const logger = new MemoryLogger(useWorkerOutput(), "WARN");
    let warnings: string[];
    let targets: string[];
    try {
      targets = (await packageApplication(app)).files.map(file => file.target);
      warnings = logger.getLogs().map(({ log }) => log?.args.join(" "));
    } finally {
      logger.close();
    }
    assert.deepStrictEqual(
      targets.filter(target => target.startsWith(".webda/")),
      [".webda/app.proto", ".webda/operations.json", ".webda/packaged.json"]
    );
    assert.deepStrictEqual(
      warnings.map(warning =>
        /^The service '(\w+)' uses '([^']+)', which is not in the package/.exec(warning)?.slice(1)
      ),
      [
        ["UI", "./webui"],
        ["Static", "./static"],
        ["NotBuilt", "out"],
        ["Files", "./data/files"]
      ]
    );
  }

  @test
  async options() {
    const { files } = await packageApplication(this.getApp(), {
      ignores: ["lib"],
      excludePatterns: ["index\\.js$"],
      modules: { excludes: ["a"], includes: ["dev"] }
    });
    const targets = files.map(file => file.target).sort();
    assert.ok(!targets.includes("lib/app.js"));
    assert.ok(!targets.some(target => target.endsWith("index.js")));
    assert.ok(!targets.some(target => target.startsWith("node_modules/a/")));
    assert.ok(targets.includes("node_modules/dev/package.json"));
  }

  @test
  async reproducible() {
    // A committed workspace: the packaged configuration bakes the git information
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.email=test@webda.io",
          "-c",
          "user.name=test",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "tag.gpgSign=false",
          ...args
        ],
        {
          cwd: this.root,
          stdio: "pipe"
        }
      );
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const contents = async () =>
      (await packageApplication(this.getApp())).files.map(file => [file.target, file.source, file.content?.toString()]);
    const first = await contents();
    await new Promise(resolve => setTimeout(resolve, 10));
    // Packaging the same sources later gives the same files
    assert.deepStrictEqual(await contents(), first);
  }

  @test
  async configuration() {
    const { files, configuration } = await packageApplication(this.getApp());
    // Deployment units are not part of the packaged application
    assert.deepStrictEqual(Object.keys(configuration.services), ["store"]);
    // Imports point to the packaged files
    assert.strictEqual(
      configuration.cachedModules.moddas["Webda/MemoryStore"].Import,
      "node_modules/lib/lib/index:MemoryStore"
    );
    assert.strictEqual(configuration.cachedModules.moddas["App/Local"].Import, "lib/app:Local");
    assert.strictEqual(configuration.cachedModules.moddas["B/Service"].Import, "node_modules/b/lib/b:Service");
    assert.strictEqual(configuration.cachedModules.models["App/Model"].Import, "lib/app:Model");
    assert.strictEqual(configuration.cachedModules.project.deployment.name, "Prod");
    assert.ok(configuration.cachedModules.project.git);
    const written = JSON.parse(files.find(file => file.target === PACKAGED_CONFIGURATION).content.toString());
    assert.deepStrictEqual(written, configuration);
    const marker = JSON.parse(files.find(file => file.target === PACKAGED_MARKER).content.toString());
    assert.strictEqual(marker.deployment, "Prod");
  }

  @test
  async excludeServices() {
    // A service injected by the CLI to run a command is not part of the packaged application
    const { configuration } = await packageApplication(this.getApp(), { excludeServices: ["store"] });
    assert.deepStrictEqual(Object.keys(configuration.services), []);
  }

  @test
  deployedConfiguration() {
    const configuration = getDeployedConfiguration(this.getApp(), { excludeServices: ["store"] });
    assert.deepStrictEqual(Object.keys(configuration.services), [], "units and excluded services are removed");
    // Imports stay valid in the source tree
    assert.strictEqual(
      configuration.cachedModules.moddas["Webda/MemoryStore"].Import,
      "../packages/lib/lib/index:MemoryStore"
    );
    assert.strictEqual(configuration.cachedModules.project.deployment.name, "Prod");
    assert.ok(configuration.cachedModules.project.git);
    assert.ok(
      !this.getApp().getConfiguration().cachedModules.project.git,
      "the application configuration is untouched"
    );
  }

  @test
  async machineRegistryKeyIsNotPackaged() {
    // The default Registry of an unpacked application is encrypted with the id of the packaging machine
    const app = this.getApp();
    const base = app.getConfiguration();
    const registry = { type: "Webda/MemoryStore", persistence: { path: ".registry", key: getMachineId() } };
    app.getConfiguration = () => ({ ...base, services: { ...base.services, Registry: registry } });
    const configuration = getDeployedConfiguration(app, { marker: true });
    assert.strictEqual(REGISTRY_KEY_ENV, "WEBDA_REGISTRY_KEY");
    assert.deepStrictEqual(configuration.services.Registry.persistence, {
      path: ".registry",
      keyEnv: "WEBDA_REGISTRY_KEY"
    });
    assert.strictEqual(registry.persistence.key, getMachineId(), "the application configuration is untouched");
    const { files } = await packageApplication(app);
    const packaged = files.find(file => file.target === PACKAGED_CONFIGURATION).content.toString();
    assert.ok(!packaged.includes(getMachineId()), "the package does not ship the machine key");
    // An explicit key is the choice of the application: kept
    registry.persistence.key = "explicit";
    assert.deepStrictEqual(getDeployedConfiguration(app).services.Registry.persistence, {
      path: ".registry",
      key: "explicit"
    });
  }

  @test
  deployedConfigurationMarker() {
    const app = this.getApp();
    const base = app.getConfiguration();
    app.getConfiguration = () => ({ ...base, $import: ["webda.import.jsonc"] });
    assert.strictEqual(PACKAGED_INLINE_KEY, "$packaged");
    const configuration = getDeployedConfiguration(app, { marker: true });
    // The inline marker carries the content of the marker file
    assert.strictEqual(configuration.$packaged.deployment, "Prod");
    assert.deepStrictEqual(configuration.$packaged.package, { name: "app", version: "1.0.0" });
    assert.deepStrictEqual(configuration.$packaged.git, configuration.cachedModules.project.git);
    assert.strictEqual(Object.keys(configuration)[0], PACKAGED_INLINE_KEY, "the marker is the first entry");
    // The imports are already merged in the configuration
    assert.strictEqual(configuration.$import, undefined);
    assert.strictEqual(getDeployedConfiguration(app).$packaged, undefined, "no marker by default");
  }

  @test
  async markerFile() {
    // The marker file and the inline marker share the same content
    const { files, configuration } = await packageApplication(this.getApp());
    const marker = JSON.parse(files.find(file => file.target === PACKAGED_MARKER).content.toString());
    assert.deepStrictEqual(marker, getDeployedConfiguration(this.getApp(), { marker: true }).$packaged);
    assert.strictEqual(configuration.$packaged, undefined, "the package uses the marker file");
  }

  @test
  async writePackage() {
    const output = join(this.root, "dist");
    const pkg = await packageApplication(this.getApp());
    writeApplicationPackage(pkg, output);
    assert.strictEqual(readFileSync(join(output, "node_modules/b/lib/b.js"), "utf-8"), "// b lib/b.js");
    assert.deepStrictEqual(JSON.parse(readFileSync(join(output, PACKAGED_CONFIGURATION), "utf-8")), pkg.configuration);
    assert.ok(existsSync(join(output, PACKAGED_MARKER)));
    // Never overwrite a previous package
    assert.throws(() => writeApplicationPackage(pkg, output), /not empty/);
    // An empty folder is fine
    const empty = join(this.root, "empty");
    mkdirSync(empty);
    writeApplicationPackage(pkg, empty);
    assert.ok(existsSync(join(empty, "package.json")));
  }

  // Windows has no executable bit
  @test({ execution: process.platform === "win32" ? "skip" : "default" })
  async writePackageKeepsExecutableBit() {
    write(join(this.appPath, "lib/cli.js"), "#!/usr/bin/env node");
    chmodSync(join(this.appPath, "lib/cli.js"), 0o755);
    const output = join(this.root, "dist");
    writeApplicationPackage(await packageApplication(this.getApp()), output);
    assert.ok(statSync(join(output, "lib/cli.js")).mode & 0o100);
    assert.ok(!(statSync(join(output, "lib/app.js")).mode & 0o100));
  }

  @test
  async importsWithoutExportNameAreRewritten() {
    const app = this.getApp();
    const cfg = app.getConfiguration();
    cfg.cachedModules.moddas["App/Default"] = { Import: "lib/app" };
    cfg.cachedModules.moddas["B/Default"] = { Import: "../node_modules/.pnpm/b@1.0.0/node_modules/b/lib/b" };
    app.getConfiguration = () => cfg;
    const { configuration } = await packageApplication(app);
    assert.strictEqual(configuration.cachedModules.moddas["App/Default"].Import, "lib/app");
    assert.strictEqual(configuration.cachedModules.moddas["B/Default"].Import, "node_modules/b/lib/b");
  }

  @test
  deployedConfigurationWithoutDeploymentNorCachedModules() {
    const app = this.getApp();
    app.getCurrentDeployment = () => undefined;
    // No deployment: the name is empty, in the project and in the marker
    const configuration = getDeployedConfiguration(app, { marker: true });
    assert.strictEqual(configuration.cachedModules.project.deployment.name, "");
    assert.strictEqual(configuration.$packaged.deployment, "");
    // An application that is not cached has no project to complete
    app.getConfiguration = () => ({ version: 4, parameters: {}, services: {} });
    const bare = getDeployedConfiguration(app, { marker: true, rewriteImport: value => value });
    assert.strictEqual(bare.cachedModules, undefined);
    assert.strictEqual(bare.$packaged.git, undefined);
    assert.deepStrictEqual(bare.$packaged.package, { name: "app", version: "1.0.0" });
  }

  @test
  writePackageCreatesEmptyFiles() {
    const output = join(this.root, "dist-empty");
    writeApplicationPackage({ files: [{ target: "nested/empty.txt" }] } as any, output);
    assert.strictEqual(readFileSync(join(output, "nested/empty.txt"), "utf-8"), "");
  }

  @test
  async additionalPackagerAndServiceCoverage() {
    const { ApplicationPackager } = await import("./packager.service.js");
    const { runWithInstanceStorage, useInstanceStorage } = await import("../core/instancestorage.js");

    // 1. Symlink cycle in folder, shared dependency (topLevel.get(name) === real), missing required dependency, and external Import
    symlinkSync(join(this.appPath, "lib"), join(this.appPath, "lib/cycle"));
    // Make 'lib' also depend on 'c' (same version as 'a' depends on, or 'b' also depend on 'c')
    const storeB = join(this.root, "node_modules/.pnpm/b@1.0.0/node_modules/b");
    write(join(storeB, "package.json"), { name: "b", version: "1.0.0", dependencies: { c: "1.0.0" } });
    // Also add a missing non-optional dependency and shared dependency 'c' to app package.json
    const pkgJson = JSON.parse(readFileSync(join(this.appPath, "package.json"), "utf-8"));
    pkgJson.dependencies["missing-dep-xyz"] = "1.0.0";
    pkgJson.dependencies["c"] = "1.0.0";
    write(join(this.appPath, "package.json"), pkgJson);

    const app = this.getApp();
    const cfg = app.getConfiguration();
    cfg.cachedModules.moddas["Ext/Outside"] = {
      Import: "../../outside/not-packaged:Outside"
    } as any;
    app.getConfiguration = () => cfg;
    app.getCurrentDeployment = () => "";
    const pkg = await packageApplication(app);
    assert.strictEqual(
      pkg.configuration.cachedModules.moddas["Ext/Outside"].Import,
      "../../outside/not-packaged:Outside"
    );

    // 2. ApplicationPackager service getApplication, getConfigurationFile, and package without deployment
    await runWithInstanceStorage({}, async () => {
      useInstanceStorage().application = app;
      (app as any).configurationFile = join(this.appPath, "webda.config.json");
      const packager = new ApplicationPackager("Packager", {} as any);
      assert.strictEqual(packager["getApplication"](), app);
      assert.strictEqual(packager["getConfigurationFile"](app), join(this.appPath, "webda.config.json"));
      const json = await packager.package(undefined, true);
      assert.ok(typeof json === "string" && json.includes("$packaged"));
    });
  }

  /**
   * Package the application
   * @param options - the package options
   * @returns the paths in the package, and the warnings
   */
  async packagePaths(options = {}): Promise<{ targets: string[]; warnings: string[] }> {
    const logger = new MemoryLogger(useWorkerOutput(), "WARN");
    try {
      const { files } = await packageApplication(this.getApp(), options);
      return {
        targets: files.map(file => file.target),
        warnings: logger.getLogs().map(({ log }) => log?.args.join(" "))
      };
    } finally {
      logger.close();
    }
  }

  @test
  async keyFilesAreLeftOut() {
    const pem = (...types: string[]) =>
      types.map(type => `-----BEGIN ${type}-----\nAA==\n-----END ${type}-----\n`).join("");
    const left = ["keys.json", "conf/.env", "conf/.env.local", "conf/Server.KEY", "conf/deep/keys.json", "2026.pem"];
    left.forEach(file => write(join(this.appPath, file), pem("PRIVATE KEY")));
    // A certificate followed by its key, and a file that is not in the PEM format
    write(join(this.appPath, "conf/both.pem"), pem("CERTIFICATE", "EC PRIVATE KEY"));
    write(join(this.appPath, "conf/unknown.pem"), "AA==");
    write(join(this.appPath, "conf/ca.pem"), pem("CERTIFICATE", "CERTIFICATE"));
    write(join(this.appPath, "conf/2026.pub.pem"), pem("PUBLIC KEY"));
    write(join(this.appPath, "conf/monkeys.json"), {});
    // Another name in the project does not hide a key file
    symlinkSync(join(this.appPath, "conf/.env"), join(this.appPath, "conf/settings.txt"));
    // A workspace package has the same rules, the files of a published one are public
    write(join(this.root, "packages/lib/lib/test.key"), "key");
    write(join(this.appPath, "node_modules/a/keys.json"), {});
    left.push("conf/both.pem", "conf/unknown.pem", "conf/settings.txt", "node_modules/lib/lib/test.key");

    const { targets, warnings } = await this.packagePaths();
    for (const file of [...left, ".env"]) {
      assert.ok(!targets.includes(file), `${file} is packaged`);
      assert.strictEqual(warnings.filter(w => w.startsWith(`${file} can hold a secret`)).length, 1, file);
    }
    assert.strictEqual(warnings.length, left.length + 1);
    for (const file of ["conf/ca.pem", "conf/2026.pub.pem", "conf/monkeys.json", "node_modules/a/keys.json"]) {
      assert.ok(targets.includes(file), `${file} is not packaged`);
    }

    // Named in the options
    const named = await this.packagePaths({ keyFiles: ["./keys.json", ".env", "node_modules/lib/lib/test.key"] });
    for (const file of ["keys.json", ".env", "node_modules/lib/lib/test.key"]) {
      assert.ok(named.targets.includes(file), `${file} is not packaged`);
    }
    assert.ok(!named.targets.includes("conf/.env"));
  }

  @test
  async keyFilesOfEveryKind() {
    const account = { type: "service_account", project_id: "p", private_key: "-----BEGIN PRIVATE KEY-----" };
    const block = (type: string) => `-----BEGIN ${type}-----\nAA==\n-----END ${type}-----\n`;
    const left: Record<string, any> = {
      "conf/service-account.json": account,
      "conf/Renamed.JSON": JSON.stringify(account, undefined, 2),
      "conf/renamed.crt": block("CERTIFICATE") + block("PRIVATE KEY"),
      "conf/server.pem.bak": block("PRIVATE KEY")
    };
    for (const name of [
      ...["a.p12", "a.PFX", "a.jks", "a.keystore", "a.p8", "a.ppk", "a.key~", "prod.env", "keys.json.bak"],
      ...["id_rsa", "ID_ED25519", "id_ecdsa_deploy", ".npmrc", ".netrc", "_netrc", ".pgpass", "kubeconfig"]
    ]) {
      left[`conf/${name}`] = "x";
    }
    const kept: Record<string, any> = {
      "conf/id_rsa.pub": "x",
      // Code named after what it handles
      "lib/id_rsa.js": "x",
      "lib/id_rsa_helper.mjs": "x",
      "lib/id_rsa.js.map": "x",
      "lib/.env.cjs": "x",
      // Too large for the key of an account
      "conf/large.json": JSON.stringify({ ...account, data: "x".repeat(1024 * 1024) }),
      "conf/id_mapping.json": {},
      "conf/environment": "x",
      "conf/account.json": { type: "service_account", client_email: "a@b.c" },
      "conf/ca.crt": block("CERTIFICATE"),
      "conf/binary.cer": "\x30\x82"
    };
    Object.entries({ ...left, ...kept }).forEach(([file, content]) => write(join(this.appPath, file), content));

    const { targets, warnings } = await this.packagePaths();
    for (const file of Object.keys(left)) {
      assert.ok(!targets.includes(file), `${file} is packaged`);
      assert.strictEqual(warnings.filter(w => w.startsWith(`${file} can hold a secret`)).length, 1, file);
    }
    for (const file of Object.keys(kept)) {
      assert.ok(targets.includes(file), `${file} is not packaged`);
    }
    const keyFiles = Object.keys(left);
    const named = await this.packagePaths({ keyFiles });
    assert.deepStrictEqual(
      keyFiles.filter(file => !named.targets.includes(file)),
      []
    );
  }

  @test
  async keyFilesMustExist() {
    write(join(this.appPath, "certs/a.pem"), "key");
    for (const name of ["certs/nope.pem", "certs"]) {
      await assert.rejects(
        () => this.packagePaths({ keyFiles: ["certs/a.pem", name] }),
        (err: any) => err.getCode() === "PACKAGE_KEY_FILE_NOT_FOUND" && err.message.includes(`names ${name}:`)
      );
    }
  }

  @test
  async keyFilesNamedInFiles() {
    write(join(this.appPath, "conf/server.key"), "key");
    write(join(this.appPath, "conf/other.key"), "key");
    write(join(this.appPath, "keys.json"), {});
    const description = JSON.parse(readFileSync(join(this.appPath, "package.json"), "utf-8"));
    write(join(this.appPath, "package.json"), { ...description, files: ["conf/", "./conf/server.key"] });
    const { targets } = await this.packagePaths();
    assert.ok(targets.includes("conf/server.key"));
    // Its folder is named, not the file
    assert.ok(!targets.includes("conf/other.key"));
    assert.ok(!targets.includes("keys.json"));
    // The whole folder
    write(join(this.appPath, "package.json"), { ...description, files: ["./"] });
    const all = (await this.packagePaths()).targets;
    assert.ok(all.includes("conf/server.key") === false && all.includes("lib/app.js"), all.join());
    write(join(this.appPath, "package.json"), { ...description, files: ["conf/", "./conf/server.key"] });
    // An option can name a file that `files` does not have
    assert.ok((await this.packagePaths({ keyFiles: ["keys.json"] })).targets.includes("keys.json"));
    // A workspace package without `files` is packaged entirely, but its key files
    write(join(this.root, "packages/lib/package.json"), { name: "lib", version: "1.0.0" });
    write(join(this.root, "packages/lib/keys.json"), {});
    const linked = (await this.packagePaths()).targets;
    assert.ok(linked.includes("node_modules/lib/src/index.ts"));
    assert.ok(!linked.includes("node_modules/lib/keys.json"));
  }

  // Windows has no named pipe in a folder
  @test({ execution: process.platform === "win32" ? "skip" : "default" })
  async specialFilesAreLeftOut() {
    // Reading a named pipe would never end
    for (const name of ["pipe", "pipe.json"]) {
      execFileSync("mkfifo", [join(this.appPath, "lib", name)]);
    }
    const { targets } = await this.packagePaths();
    assert.ok(targets.includes("lib/app.js"));
    assert.ok(!targets.some(target => target.includes("pipe")));
  }

  @test
  async linksOutOfTheProject() {
    write(join(this.root, "outside/notes.txt"), "outside");
    symlinkSync(join(this.root, "outside"), join(this.appPath, "lib/shared"));
    const refused = err => err.code === "PACKAGE_OUTSIDE_PROJECT";
    await assert.rejects(() => this.packagePaths(), refused);
    rmSync(join(this.appPath, "lib/shared"));
    symlinkSync(join(this.root, "outside/notes.txt"), join(this.appPath, "lib/notes.txt"));
    await assert.rejects(() => this.packagePaths(), refused);
    // A file the application excludes is not read
    await this.packagePaths({ excludePatterns: ["notes\\.txt$"] });
    rmSync(join(this.appPath, "lib/notes.txt"));
    const description = JSON.parse(readFileSync(join(this.appPath, "package.json"), "utf-8"));
    write(join(this.appPath, "package.json"), { ...description, files: ["lib", "lib/../../outside"] });
    await assert.rejects(() => this.packagePaths(), refused);
    // A link inside the project is followed, a name starting with dots is not a parent folder
    write(join(this.appPath, "package.json"), description);
    write(join(this.appPath, "lib/..data/file.txt"), "inside");
    symlinkSync(join(this.appPath, "lib/..data"), join(this.appPath, "lib/link"));
    const { targets } = await this.packagePaths();
    assert.ok(targets.includes("lib/link/file.txt") || targets.includes("lib/..data/file.txt"));
  }

  @test
  packagedMode() {
    const modes = [undefined, 0o100644, 0o100664, 0o100600, 0o100640, 0o100444, 0o100755, 0o100775, 0o100700, 0o100744];
    assert.deepStrictEqual(
      modes.map(mode => getPackagedMode(mode).toString(8)),
      ["644", "644", "644", "600", "640", "644", "755", "755", "700", "744"]
    );
  }

  // Windows has no permission for the group and the others
  @test({ execution: process.platform === "win32" ? "skip" : "default" })
  async modesAreNotWidened() {
    write(join(this.appPath, "lib/private.txt"), "private");
    chmodSync(join(this.appPath, "lib/private.txt"), 0o600);
    const output = join(this.root, "dist");
    const mode = (file: string) => statSync(join(output, file)).mode & 0o777;
    writeApplicationPackage(await packageApplication(this.getApp()), output);
    assert.strictEqual(mode("lib/private.txt"), 0o600);
    assert.strictEqual(mode("lib/app.js"), 0o644);
    assert.strictEqual(mode(PACKAGED_CONFIGURATION), 0o644);
    rmSync(output, { recursive: true });
    // The deployed configuration is as private as the files it comes from
    const app = this.getApp();
    app.configurationFile = join(this.appPath, "webda.config.jsonc");
    app.deploymentFile = join(this.appPath, "deployments/Prod.json");
    chmodSync(app.deploymentFile, 0o600);
    writeApplicationPackage(await packageApplication(app), output);
    assert.strictEqual(mode(PACKAGED_CONFIGURATION), 0o600);
  }

  @test
  rejectsUnsafePackageTargets() {
    const output = join(this.root, "unsafe-out");
    for (const target of ["", "a\0b", "a\\b", "/abs", ".", "./."]) {
      assert.throws(
        () => writeApplicationPackage({ files: [{ target, content: "x" }] } as any, output),
        (err: any) => err.code === "PACKAGE_INVALID_TARGET",
        target
      );
    }
    assert.throws(
      () => writeApplicationPackage({ files: [{ target: "a/../../b", content: "x" }] } as any, output),
      (err: any) => err.code === "PACKAGE_OUTSIDE_PROJECT"
    );
  }
}
