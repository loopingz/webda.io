import { suite, test } from "@webda/test";
import * as assert from "assert";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Core, runWithInstanceStorage, UnpackedApplication, useInstanceStorage } from "@webda/core";

const PACKAGES = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The sources of the application: filters inherited from the shipped ones, and an operation they protect */
const SOURCES = `import { ClientCertificateFilter, CORSFilter, Operation, RequestFilter, Service, useRouter } from "@webda/core";
import { AsyncJobService } from "@webda/async";
import { HawkService } from "@webda/hawk";

/** @WebdaModda */
export class Vault extends Service {
  /** @returns what the filters protect */
  @Operation({ rest: { method: "get", path: "vault" }, graphql: { query: "vaultRead" } })
  async read(): Promise<{ content: string }> {
    return { content: "opened" };
  }
}

/** @WebdaModda */
export class MyHawk extends HawkService {}
/** @WebdaModda */
export class MyHawkAgain extends MyHawk implements RequestFilter, CORSFilter {}
/** @WebdaModda */
export class MyCertificates extends ClientCertificateFilter {}
/** @WebdaModda */
export class MyJobs extends AsyncJobService {}

/** Accepts the requests, whatever the check. @WebdaModda */
export class OpenHawk extends HawkService {
  async checkRequest(): Promise<boolean> {
    return true;
  }
}

/** @WebdaModda */
export class Forgotten extends Service {
  async checkRequest(): Promise<boolean> {
    return false;
  }
}

/** @WebdaModda */
export class Registering extends Forgotten {
  async init(): Promise<this> {
    await super.init();
    useRouter().registerRequestFilter(this);
    return this;
  }
}

/** Disabled by its configuration. @WebdaModda */
export class Disabled extends MyHawk {
  getCapabilities() {
    return {};
  }
}
`;

/** Services that inherit their filter from a shipped one: built by the compiler, then started */
@suite
class InheritedFiltersTest {
  app!: string;
  output!: string;

  /** Build the application, with the packages it depends on as they are published */
  async beforeAll(): Promise<void> {
    this.app = realpathSync(mkdtempSync(join(tmpdir(), "graphql-filters-")));
    mkdirSync(join(this.app, "node_modules", "@webda"), { recursive: true });
    mkdirSync(join(this.app, "src"));
    const dependencies = ["core", "models", "async", "hawk", "graphql"];
    for (const name of dependencies) {
      symlinkSync(join(PACKAGES, name), join(this.app, "node_modules", "@webda", name), "junction");
    }
    const files: Record<string, string> = {
      "package.json": JSON.stringify({
        name: "filters-app",
        version: "1.0.0",
        type: "module",
        dependencies: Object.fromEntries(dependencies.map(name => [`@webda/${name}`, "*"])),
        webda: { namespace: "Filters" }
      }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "nodenext",
          moduleResolution: "nodenext",
          rootDir: "src",
          outDir: "lib",
          declaration: true,
          skipLibCheck: true,
          types: []
        },
        include: ["src/**/*"]
      }),
      "webda.config.json": JSON.stringify({ version: 4, services: {} }),
      "src/app.service.ts": SOURCES
    };
    for (const [path, content] of Object.entries(files)) writeFileSync(join(this.app, path), content);
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [join(PACKAGES, "compiler", "lib", "shell.js"), "build"],
      {
        cwd: this.app,
        // The executables of the package manager set it: the application only sees its own packages
        env: { ...process.env, NODE_PATH: "" }
      }
    ).catch(err => {
      throw new Error(`The application does not build:\n${err.stdout}${err.stderr}`, { cause: err });
    });
    this.output = stdout + stderr;
  }

  /** Remove the application */
  async afterAll(): Promise<void> {
    rmSync(this.app, { recursive: true, force: true });
  }

  /**
   * Start the application with a filter
   * @param filter - configuration of the filter
   * @param run - what to do with it, `call` sends a request to the operation by REST then by GraphQL
   */
  async start(
    filter: any,
    run: (call: (headers?: Record<string, string>) => Promise<Response[]>, core: Core) => Promise<void>
  ): Promise<void> {
    writeFileSync(
      join(this.app, "webda.config.json"),
      JSON.stringify({
        version: 4,
        parameters: { ignoreBeans: true },
        services: {
          HttpServer: { type: "Webda/HttpServer" },
          Rest: { type: "Webda/RESTOperationsTransport" },
          GraphQL: { type: "Webda/GraphQLService" },
          Vault: { type: "Filters/Vault" },
          Filter: filter
        }
      })
    );
    await runWithInstanceStorage({}, async () => {
      const application = new UnpackedApplication(join(this.app, "webda.config.json"));
      useInstanceStorage().application = application;
      await application.load();
      const core = new Core(application);
      try {
        await core.init();
        const http = core.getService<any>("HttpServer");
        await http.start("127.0.0.1", 0);
        const url = `http://127.0.0.1:${(http.server.address() as AddressInfo).port}`;
        await run(
          async (headers = {}) => [
            await fetch(`${url}/vault`, { headers }),
            await fetch(`${url}/graphql`, {
              method: "POST",
              headers: { "content-type": "application/json", ...headers },
              body: JSON.stringify({ query: "{ vaultRead { content } }" })
            })
          ],
          core
        );
      } finally {
        await core.stop();
      }
    });
  }

  @test
  async refuseWhatTheirParentRefuses() {
    const hawk = { dynamicSessionKey: "csrf" };
    const jobs = { localLaunch: true, queue: "", runners: [] };
    for (const [types, parameters] of <[string[], any][]>[
      [["Webda/Hawk", "Filters/MyHawk", "Filters/MyHawkAgain"], hawk],
      [["Webda/ClientCertificateFilter", "Filters/MyCertificates"], {}],
      [["Webda/AsyncJobService", "Filters/MyJobs"], jobs],
      [["Filters/Registering"], {}]
    ]) {
      for (const type of types) {
        await this.start({ type, ...parameters }, async (call, core) => {
          for (const headers of [{}, { authorization: 'Hawk id="other", ts="1", nonce="n", mac="m"' }]) {
            for (const response of await call(headers)) {
              assert.strictEqual(response.status, 403, `${type} ${response.url} ${await response.text()}`);
            }
          }
          const filter = core.getService("Filter");
          const router: any = useInstanceStorage().router;
          assert.strictEqual(router._requestFilters.filter((f: any) => f === filter).length, 1, type);
        });
      }
    }
  }

  @test
  async letTheRequestsPassWithoutFilter() {
    await this.start({ type: "Filters/Disabled", dynamicSessionKey: "csrf" }, async call => {
      const [rest, graphql] = await call();
      assert.deepStrictEqual(await rest.json(), { content: "opened" });
      assert.deepStrictEqual(await graphql.json(), { data: { vaultRead: { content: "opened" } } });
    });
  }

  @test
  async keepTheOriginsClosed() {
    for (const [type, ...statuses] of <[string, number, number][]>[
      ["Webda/Hawk", 403, 403],
      ["Filters/MyHawk", 403, 403],
      // A filter that accepts the request does not vouch for the origin of one that can change something
      ["Filters/OpenHawk", 200, 403]
    ]) {
      await this.start({ type, dynamicSessionKey: "csrf" }, async call => {
        for (const headers of [{}, { authorization: 'Hawk id="other", ts="1", nonce="n", mac="m"' }]) {
          for (const [i, response] of (await call({ origin: "https://other.example.com", ...headers })).entries()) {
            assert.strictEqual(response.status, statuses[i], `${type} ${response.url}`);
            assert.strictEqual(response.headers.get("access-control-allow-origin"), null, `${type} ${response.url}`);
          }
        }
      });
    }
  }

  @test
  async stopTheStartWhenIgnored() {
    const module = JSON.parse(readFileSync(join(this.app, "webda.module.json"), "utf8"));
    assert.strictEqual(module.moddas["Filters/Forgotten"].capabilities, undefined);
    assert.match(this.output, /Forgotten has a checkRequest\(\) that is never called/);
    await assert.rejects(
      () => this.start({ type: "Filters/Forgotten" }, async () => {}),
      /checkRequest\(\) of these services is never called:\n - Filter \(Filters\/Forgotten\)\nAdd `implements RequestFilter`/
    );
  }
}
