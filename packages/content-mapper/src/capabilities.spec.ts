import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openSession } from "./context.ts";
import { generateWebdaModule } from "./module.ts";

/** The packages of the application, as their build publishes them: declarations only */
const packages: Record<string, string> = {
  "node_modules/@webda/core/package.json": '{ "name": "@webda/core", "type": "module", "types": "index.d.ts" }',
  "node_modules/@webda/core/index.d.ts": `
export declare abstract class Service { getName(): string; }
/** @WebdaCapability request-filter */
export interface RequestFilter { checkRequest(ctx: any, type: "AUTH"): Promise<boolean>; }
/** @WebdaCapability cors-filter */
export interface CORSFilter { checkRequest(ctx: any, type: "CORS"): Promise<boolean>; }
/** @WebdaCapability store */
export interface MigratableStore {}
export declare class Router extends Service {
  registerRequestFilter(filter: RequestFilter): void;
  registerCORSFilter(filter: CORSFilter): void;
  checkRequest(ctx: any): Promise<boolean>;
}
export declare function useRouter(): Router;
`,
  "node_modules/filters/package.json": '{ "name": "filters", "type": "module", "types": "index.d.ts" }',
  "node_modules/filters/index.d.ts": `
import { CORSFilter, MigratableStore, RequestFilter, Service } from "@webda/core";
export default class HawkService<T = any> extends Service implements RequestFilter, CORSFilter {
  checkRequest(ctx: any): Promise<boolean>;
}
export { HawkService };
export declare class Origins extends Service implements CORSFilter { checkRequest(ctx: any): Promise<boolean>; }
export declare class FileStore extends Service implements MigratableStore {}
export declare class Intermediate extends HawkService<string> {}
`
};

/**
 * Services of the application: name to heritage clauses and members
 */
const services: Record<string, [heritage: string, members?: string]> = {
  Sub: ["extends HawkService"],
  Deep: ["extends Sub"],
  AcrossLevels: ["extends Intermediate"],
  FromFunction: ["extends withTenant()"],
  Twice: ["extends HawkService implements RequestFilter, CORSFilter"],
  Extended: ["extends Service implements ApiFilter", "async checkRequest() { return true; }"],
  MyStore: ["extends FileStore implements CORSFilter", "async checkRequest() { return true; }"],
  Redefined: ["extends HawkService", "async checkRequest(ctx: any) { return super.checkRequest(ctx); }"],
  RedefinedAuth: ["extends HawkService implements RequestFilter", "async checkRequest() { return true; }"],
  RedefinedAsProperty: ["extends Sub", "checkRequest = async () => true;"],
  BelowRedefined: ["extends Redefined"],
  RedefinedBoth: ["extends HawkService implements RequestFilter, CORSFilter", "async checkRequest() { return true; }"],
  RedefinedOrigins: ["extends Origins", "async checkRequest() { return true; }"],
  Plain: ["extends Service implements Unnamed, Partial<RequestFilter>"],
  Undeclared: ["extends Service", "async checkRequest() { return true; }"],
  BelowUndeclared: ["extends Undeclared"],
  Registering: [
    "extends Service",
    "async checkRequest() { return true; }\n  init() { useRouter().registerRequestFilter(this); }"
  ],
  BelowRegistering: ["extends Registering"],
  MyRouter: ["extends Router"]
};

describe("capabilities of the services", () => {
  let appPath: string;
  let generated: ReturnType<typeof generateWebdaModule>;

  /**
   * Generate the module of an application
   * @param content - its services
   * @returns the module, its errors and its warnings
   */
  const generate = (content: typeof services) => {
    const source = Object.entries(content)
      .map(
        ([name, [heritage, members = ""]]) =>
          `/** @WebdaModda */\nexport class ${name} ${heritage} {\n  ${members}\n}\n`
      )
      .join("\n");
    writeFileSync(
      join(appPath, "src", "app.service.ts"),
      `import { CORSFilter, RequestFilter, Router, Service, useRouter } from "@webda/core";
import HawkService, { FileStore, Intermediate, Origins } from "filters";
export interface ApiFilter extends RequestFilter {}
/** @WebdaCapability */
export interface Unnamed {}
const withTenant = () => class extends HawkService { tenant: string; };
${source}`
    );
    const session = openSession(join(appPath, "tsconfig.json"), appPath);
    try {
      return generateWebdaModule(session.ctx, { appPath, namespace: "Test" });
    } finally {
      session.dispose();
    }
  };

  beforeAll(() => {
    appPath = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-capabilities-")));
    const files: Record<string, string> = {
      ...packages,
      "package.json": '{ "name": "app", "type": "module" }',
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: false, types: [], module: "nodenext", target: "ES2022" },
        include: ["src/**/*"]
      }),
      "src/app.service.ts": ""
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(appPath, path)), { recursive: true });
      writeFileSync(join(appPath, path), content);
    }
    generated = generate(services);
  });
  afterAll(() => rmSync(appPath, { recursive: true, force: true }));

  it("come from every parent class, compiled packages included", () => {
    expect(generated.errors).toEqual([]);
    const both = ["cors-filter", "request-filter"];
    expect(
      Object.fromEntries(
        Object.keys(services).map(name => [name, generated.module.moddas[`Test/${name}`].capabilities])
      )
    ).toEqual({
      Sub: both,
      Deep: both,
      AcrossLevels: both,
      FromFunction: both,
      Twice: both,
      Extended: ["request-filter"],
      MyStore: ["cors-filter", "store"],
      // A checkRequest() that ignores its type must not accept the origins the author did not mean to
      Redefined: ["request-filter"],
      RedefinedAuth: ["request-filter"],
      RedefinedAsProperty: ["request-filter"],
      BelowRedefined: ["request-filter"],
      RedefinedBoth: both,
      RedefinedOrigins: ["cors-filter"],
      Plain: undefined,
      Undeclared: undefined,
      BelowUndeclared: undefined,
      Registering: undefined,
      BelowRegistering: undefined,
      MyRouter: undefined
    });
  });

  it("warns about a checkRequest() that is not registered as its author may expect", () => {
    const about = (name: string) => generated.warnings.filter(warning => warning.includes(` ${name} `));
    for (const name of ["Undeclared", "BelowUndeclared"]) {
      expect(about(name)).toHaveLength(1);
      expect(about(name)[0]).toMatch(/app\.service\.ts: \w+ has a checkRequest\(\).*implements RequestFilter/);
    }
    for (const name of ["Redefined", "RedefinedAsProperty"]) {
      expect(about(name)).toHaveLength(1);
      expect(about(name)[0]).toMatch(/redefines checkRequest\(\).*implements RequestFilter, CORSFilter/);
    }
    expect(generated.warnings).toHaveLength(4);
  });

  it("refuses a checkRequest() that would silently stop filtering the requests", () => {
    const { errors } = generate({
      OnlyOrigins: ["extends HawkService implements CORSFilter", "async checkRequest() { return true; }"]
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/OnlyOrigins redefines checkRequest\(\).*implements RequestFilter, CORSFilter/);
  });
});
